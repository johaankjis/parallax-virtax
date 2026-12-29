"""Additional Phase 2A telemetry checks. Keep both Milestone 1 verifiers independent."""
import ipaddress
import json
import struct
import sys
from pathlib import Path

from agent_probe import events


def check(rows, address):
    if any(r["event"] == "failed" for r in rows):
        raise ValueError("agent reported failure")
    events = [r["event"] for r in rows if r["event"] != "stats"]
    if events != ["armed", "translated"]:
        raise ValueError("expected one arm and one activation")
    armed, active = [r for r in rows if r["event"] != "stats"]
    if not armed["inode"] or armed["inode"] != active["inode"] or active["address"] != address:
        raise ValueError("socket or address mismatch")
    counters = [r for r in rows if r["event"] == "stats"]
    if not counters or not (counters[-1]["rx"] > 0 and counters[-1]["tx"] > 0):
        raise ValueError("no evidence of bidirectional translation")
    for row in counters:
        if row["errors"] or row["collisions"]:
            raise ValueError("classifier errors or tuple collisions")
    return counters[-1]


def gateway_state(report):
    """The default gateway and whether eth0 has its hardware address."""
    def rows(name):
        result = report.get(name, {}).get("value", {})
        return json.loads(result["stdout"] or "[]") if result.get("rc") == 0 else []
    gateway = next((row.get("gateway") for row in rows("default_route")), None)
    return gateway, any(row.get("dst") == gateway and row.get("lladdr") for row in rows("neighbours"))


def health(report, plan, stage, source=None):
    """Evaluate independent checks from one saved guest snapshot."""
    checks = {}

    def verify(name, observed, expected):
        checks[name] = {"ok": observed == expected, "observed": observed, "expected": expected}

    def value(name, default=None):
        return report.get(name, {}).get("value", default)

    log = value("log")
    stderr = value("verifier_and_errors")
    def parse(name, text):
        try:
            rows = events(text or "")
        except ValueError as error:
            verify(name, str(error), "parseable JSON events")
            return []
        verify(name, text is not None, True)
        return rows

    stdout_events = parse("agent_log", log)
    error_events = parse("error_log_readable", stderr)
    verify("process_exists", value("process") is not None, True)
    verify("process_identity", report.get("identity"), True)
    exit_state = report.get("exit", {})
    verify("exit", exit_state, {"value": None})
    verify("agent_failure", [r for r in stdout_events + error_events if r.get("event") == "failed"], [])
    verify("error_log", stderr, "")
    armed = [r.get("inode") for r in stdout_events if r.get("event") == "armed"]
    active = [[r.get("inode"), r.get("address")] for r in stdout_events if r.get("event") == "translated"]
    verify("armed", len(armed) == 1 and bool(armed[0]), True)
    expected_activation = []
    if stage != "armed":
        expected_activation = [[armed[0], plan["self_new"]]] if armed else "armed event missing"
    verify("activation", active, expected_activation)

    kernel = value("kernel", {})
    programs = kernel.get("program_ids", [])
    verify("programs", len(programs), 2)
    attachments = kernel.get("attachments", {})
    for direction in ("ingress", "egress"):
        links = attachments.get(direction, [])
        verify(direction, len(links) == 1 and links[0]["prog_id"] in programs, True)
    if source is not None:
        original = source.get("kernel", {}).get("value", {})
        verify("inherited_links", attachments, original.get("attachments"))
        verify("inherited_process", value("launch"), source.get("launch", {}).get("value"))

    maps = kernel.get("maps", {})
    plan_bytes = b"".join(ipaddress.IPv4Address(plan[k]).packed
                          for k in ("self_old", "peer_old", "self_new", "peer_new"))
    plan_bytes += struct.pack("!HH", plan["self_port"], plan["peer_port"])
    verify("plan_map", maps.get("plan", {}).get("value"), [plan_bytes.hex()])
    verify("gate_mode", maps.get("mode", {}).get("value"), [0 if stage == "armed" else 1])
    counters = maps.get("stats", {}).get("value", [])
    verify("counter_map", len(counters), 5)
    if len(counters) == 5:
        rx, tx, gated, collisions, errors = counters
        verify("classifier_errors", errors, 0)
        verify("tuple_collisions", collisions, 0)
        if stage in ("inherited", "final"):
            verify("translated_both_directions", min(rx, tx) > 0, True)

    addresses = value("addresses", {})
    interfaces = json.loads(addresses["stdout"]) if addresses.get("rc") == 0 else []
    own = plan["self_old"] if stage == "armed" else plan["self_new"]
    by_iface = {device["ifname"]: [(item["local"], item["prefixlen"]) for item in device["addr_info"]]
                for device in interfaces}
    verify("eth0", by_iface.get("eth0"), [(own, 32)])
    verify("old_loopback_alias", (plan["self_old"], 32) in by_iface.get("lo", []), stage != "armed")

    announce = value("arp_announce", {})
    if stage == "armed":
        verify("arp_announce_readable", "effective" in announce, True)
    else:
        verify("arp_announce", (announce.get("eth0"), announce.get("effective")), (2, 2))
        before = source.get("arp_announce", {}).get("value", {}) if source is not None else {}
        verify("arp_announce_all_unchanged", announce.get("all"), before.get("all"))
    if stage in ("inherited", "final"):
        verify("gateway_neighbour", gateway_state(report)[1], True)
    return checks


def load_health(root, stage):
    reports = {}
    for role, plan_name in (("client", "plan.json"), ("server", "plan-server.json")):
        try:
            plan = json.loads((root / plan_name).read_text())
            report = json.loads((root / "diagnostics" / stage / role / "state.json").read_text())
            armed = root / "diagnostics" / "armed" / role / "state.json"
            source = json.loads(armed.read_text()) if stage != "armed" else None
            reports[role] = health(report, plan, stage, source)
        except (OSError, ValueError, KeyError, TypeError) as error:
            reports[role] = {"diagnostics": {"ok": False, "observed": str(error)}}
    return reports


def main(root):
    for role, plan in (("client", "plan.json"), ("server", "plan-server.json")):
        address = json.loads((root / plan).read_text())["self_new"]
        lines = (root / f"translate-{role}.log").read_text().splitlines()
        print(role, check([json.loads(s) for s in lines if s.startswith("{")], address))


if __name__ == "__main__":
    root = Path(sys.argv[1])
    if len(sys.argv) > 2:
        results = load_health(root, sys.argv[2])
        print(json.dumps(results, indent=2))
        sys.exit(not all(row["ok"] for checks in results.values() for row in checks.values()))
    main(root)
