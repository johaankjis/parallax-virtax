"""Three guests with eleven connections, through the group agent. Runs in run.sh's VM; see
scenario.py for what the stand-in worker and the restore model, and do not."""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

from scenario import CODE, Worker, address, inside, inside_pids, namespace, rows, start, wait

OLD = {"a": "10.64.0.4", "b": "10.64.0.5", "c": "10.64.0.6"}
NEW = {"a": "10.70.2.11", "b": "10.70.2.12", "c": "10.70.2.13"}
ROOT = Path("/run/group")
AGENT = CODE / "agent-after"
SERVICE_GROUP = "--service-group" in sys.argv[1:]
failures = []


def check(name, good, detail=""):
    print(f"CHECK {'ok  ' if good else 'FAIL'} {name} {'' if good else detail}", flush=True)
    if not good:
        failures.append(name)


def status(role, generation):
    try:
        return json.loads((ROOT / role / generation / "status.json").read_text())
    except (OSError, ValueError):
        return {"phase": None}


def arm(role, generation, prefix=(), *, standalone=False, **extra):
    directory = ROOT / role / generation
    directory.mkdir(parents=True, exist_ok=True)
    members = [{"name": r, "old": OLD[r], "new": NEW[r]} for r in OLD]
    (directory / "config.json").write_text(json.dumps(
        {"version": 1, "generation": generation, "self": role, "members": members, **extra}))
    if SERVICE_GROUP and not standalone:
        prefix = prefix or ("/usr/bin/env", "PATH=/nonexistent")
        mode = "service-group"
    else:
        mode = "group"
    return start(role, directory / "agent.log", *prefix, AGENT, mode, directory)


def phases(generation, phase, roles=OLD, seconds=20):
    good = wait(seconds, lambda: all(status(r, generation)["phase"] == phase for r in roles))
    check(f"{generation}: {phase}", good, {r: status(r, generation) for r in roles})
    return good


def latest():
    """The last echoed number of every connection of every client."""
    found = {}
    for role in ("a", "c"):
        for row in rows(ROOT / role / "client.jsonl"):
            if row["event"] == "echo":
                found[row["id"]] = row["seq"]
    return found


def advance(name, ids, count=10, seconds=45):
    before, began = latest(), time.monotonic()
    good = wait(seconds, lambda: all(latest().get(i, 0) >= before.get(i, 0) + count for i in ids))
    check(f"{name}: {len(ids)} connections advance", good,
          {i: (before.get(i), latest().get(i)) for i in ids})
    return time.monotonic() - began


def mirrored(reports):
    """What a coordinator must check while all are armed: both ends list every connection."""
    ends = {(r, f["local_port"], f["peer"], f["peer_port"]) for r, s in reports.items() for f in s["flows"]}
    return {(p, pp, r, lp) for r, lp, p, pp in ends} == ends


def connect(role, host, port, source=("", 0), seconds=3):
    script = ("import socket,sys\ns=socket.socket(); s.setsockopt(1,2,1); s.settimeout(float(sys.argv[5]))\n"
              "s.bind((sys.argv[3],int(sys.argv[4]))); s.connect((sys.argv[1],int(sys.argv[2])))\n"
              "s.sendall(b'x'); assert s.recv(1)==b'x'; print(s.getsockname()[1])")
    done = subprocess.run(["ip", "netns", "exec", role, "python3", "-c", script, host, str(port),
                           source[0], str(source[1]), str(seconds)], text=True, capture_output=True)
    return int(done.stdout) if done.returncode == 0 else None


def main():
    for role in OLD:
        (ROOT / role).mkdir(parents=True)
        namespace(role, OLD[role])
    worker = Worker(OLD)
    worker.start()
    children = []
    serve = lambda role, name, *args: children.append(
        start(role, ROOT / role / name, "python3", CODE / "traffic.py", *args))
    late = ROOT / "accept-now"
    serve("a", "server.jsonl", "server", 7000)
    serve("b", "server.jsonl", "server", 9000, "--dual")
    serve("b", "late.jsonl", "server", 9100, "--late", late)
    serve("c", "server.jsonl", "server", 9000)
    time.sleep(2)
    # One client port to two peers, several connections to one peer, and both directions.
    serve("a", "client.jsonl", "client", ROOT / "a", "ab1=10.64.0.5:9000:40001", "ab2=10.64.0.5:9000:40002",
          "ab3=10.64.0.5:9000:40003", "ac1=10.64.0.6:9000:40001", "ac2=10.64.0.6:9000", "ac3=10.64.0.6:9000",
          "late=10.64.0.5:9100")
    serve("c", "client.jsonl", "client", ROOT / "c", "ca1=10.64.0.4:7000", "ca2=10.64.0.4:7000",
          "cb1=10.64.0.5:9000:40001", "cb2=10.64.0.5:9000")
    moving = ["ab1", "ab2", "ab3", "ac1", "ac2", "ac3", "ca1", "ca2", "cb1", "cb2"]
    advance("baseline", moving)

    for role in OLD:
        arm(role, "expiry", max_gate_seconds=2)
    phases("expiry", "expired")
    advance("after an unanswered gate expires", moving)

    for role in OLD:
        arm(role, "release")
    if phases("release", "armed"):
        held = latest()
        time.sleep(1)
        check("armed gate holds all traffic", latest() == held)
    for role in OLD:
        (ROOT / role / "release" / "release").touch()
    phases("release", "released")
    advance("originals after release", moving)

    broken = arm("b", "refused")
    phases("refused", "armed", ["b"])
    inside("b", "ip", "addr", "add", "10.99.0.9/32", "dev", "eth0")
    phases("refused", "failed", ["b"])
    check("a failed original removes its gate and exits",
          broken.wait(5) == 1 and status("b", "refused").get("gate") == "removed", status("b", "refused"))
    inside("b", "ip", "addr", "del", "10.99.0.9/32", "dev", "eth0")
    advance("originals after a failed arming", moving)
    again = arm("b", "refused")
    check("a used directory is refused", again.wait(5) == 1)

    lacking = arm("b", "no-ip", ("/usr/bin/env", "PATH=/nonexistent"), standalone=True)
    check("a guest without the ip tool is refused before arming",
          lacking.wait(5) == 1 and status("b", "no-ip")["phase"] is None)
    advance("originals after refused starts", moving)
    connect("a", OLD["b"], 9000)  # leaves a TIME_WAIT behind
    time.sleep(3)
    for role in OLD:
        arm(role, "fork")
    phases("fork", "armed")
    armed = {r: status(r, "fork") for r in OLD}
    check("every connection is discovered", {r: len(s["flows"]) for r, s in armed.items()} == {"a": 9, "b": 6, "c": 7},
          {r: [(f["peer"], f["local_port"], f["peer_port"]) for f in s["flows"]] for r, s in armed.items()})
    check("both ends agree", mirrored(armed))
    check("the unaccepted connection has no inode yet",
          [f["inode"] for f in armed["b"]["flows"] if f["local_port"] == 9100] == [0])
    check("TIME_WAIT is reported, not inherited", armed["a"]["skipped"]["not_established"] == {"TIME_WAIT": 1},
          armed["a"]["skipped"])
    worker.arp.clear()
    before = latest()
    for role in OLD:
        worker.assigned[role] = NEW[role]
    for role in OLD:
        address(role, NEW[role], OLD[role])
    restored = time.monotonic()
    phases("fork", "active")
    advance("fork", moving)
    print(f"INFO all inherited connections moved within {time.monotonic() - restored:.1f} s of the restore, "
          f"with data in flight; numbers at the restore {before}", flush=True)
    check("ARP came only from new addresses",
          bool(worker.arp) and all(a["answered"] for a in worker.arp), worker.arp)
    inherited = [r for role in ("a", "c") for r in rows(ROOT / role / "client.jsonl")]
    for name in moving:
        mine = [r for r in inherited if r.get("id") == name]
        numbers = [r["seq"] for r in mine if r["event"] == "echo"]
        check(f"{name}: one socket, no gap", len({r["inode"] for r in mine}) == 1
              and numbers == list(range(1, len(numbers) + 1)) and {r["event"] for r in mine} == {"connect", "echo"},
              mine[-1])
    late.touch()
    check("a connection accepted only in the fork carries its queued data",
          wait(20, lambda: latest().get("late", 0) >= 5))
    time.sleep(1.5)
    reports = {r: status(r, "fork") for r in OLD}
    for role, report in reports.items():
        counters = report["counters"]
        # Read one after another under traffic, connections first: the total can be slightly ahead.
        gaps = [counters[way] - sum(f[way] for f in report["flows"]) for way in ("rx", "tx")]
        check(f"{role}: every connection moves both ways, and the total agrees",
              all(f["rx"] and f["tx"] for f in report["flows"]) and all(0 <= gap <= 20 for gap in gaps),
              (gaps, report))
        check(f"{role}: no errors, collisions, unplanned or malformed",
              not any(counters[k] for k in ("errors", "collisions", "unplanned", "malformed")), counters)

    inside("a", "sh", "-c", "echo 40001 40004 > /proc/sys/net/ipv4/ip_local_port_range")
    port = connect("a", NEW["b"], 9000)
    check("a fresh connection avoids inherited ports", port == 40004, port)
    check("fresh connection to a second peer", connect("c", NEW["a"], 7000) is not None)
    check("a program binding an inherited tuple is stopped", connect("a", NEW["b"], 9000, (NEW["a"], 40001)) is None)
    check("a fork cannot use the original's addresses",
          connect("a", OLD["b"], 9000, (OLD["a"], 45555)) is None and connect("a", OLD["b"], 9000, seconds=2) is None)
    time.sleep(1.5)
    counters = status("a", "fork")["counters"]
    check("each is counted", counters["fresh"] and counters["collisions"] and counters["unplanned"]
          and not counters["errors"], counters)
    advance("inherited connections beside them", moving)

    (ROOT / "a" / "abort-ab3").touch()
    state = lambda role, local, peer: [f["state"] for f in status(role, "fork")["flows"]
                                       if (f["local_port"], f["peer_port"]) == (local, peer) and f["peer"] in "ab"]
    check("a reset inherited connection closes at both ends",
          wait(10, lambda: state("a", 40003, 9000) == state("b", 9000, 40003) == ["closed"]),
          (state("a", 40003, 9000), state("b", 9000, 40003)))
    check("its tuple can be used again", connect("a", NEW["b"], 9000, (NEW["a"], 40003)) == 40003)
    moving.remove("ab3")
    advance("the others", moving)

    inside("c", "ip", "addr", "add", "10.99.0.9/32", "dev", "eth0")
    phases("fork", "failed", ["c"])
    check("a failed fork closes its gate", status("c", "fork").get("gate") == "closed", status("c", "fork"))
    still = status("c", "fork")
    check("with the gate closed the counters add up exactly",
          all(still["counters"][way] == sum(f[way] for f in still["flows"]) for way in ("rx", "tx")), still)
    held = latest()
    advance("members apart from the failed one", ["ab1", "ab2"])
    now = latest()
    check("nothing crosses the closed gate", all(now[i] <= held[i] + 1 for i in moving if "c" in i), (held, now))
    print("INFO final " + json.dumps({r: status(r, "fork")["counters"] for r in OLD}), flush=True)
    for role in OLD:
        for pid in inside_pids(role):
            os.kill(pid, 9)
    worker.done = True
    return 1 if failures else 0


if __name__ == "__main__":
    assert os.getpid() < 5000 and Path("/parallax-disposable-vm").exists(), "only inside run.sh's VM"
    code = main()
    print("GROUP-FAILURES " + json.dumps(failures), flush=True)
    sys.exit(code)
