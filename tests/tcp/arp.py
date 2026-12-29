"""Did each fork ask for its gateway from its new address, and did that let inherited traffic out?

Reads one run's evidence. Exit status: 0 supported, 1 contradicted, 2 not established.
"""
import json
import socket
import struct
import sys
from collections import namedtuple
from pathlib import Path

from check_agent import gateway_state
from packets import COOKED_V2, Inconclusive, packets, records

Arp = namedtuple("Arp", "t outgoing operation sender target")
REQUEST, REPLY, OUTGOING = 1, 2, 4


def arps(raw):
    found = []
    for link, record in raw:
        if link != COOKED_V2:
            raise Inconclusive(f"unsupported link type {link}")
        seconds, fraction = struct.unpack_from("<II", record)
        frame = record[16:]
        body = frame[20:48]
        if frame[:2] != b"\x08\x06" or len(body) < 28:
            continue
        found.append(Arp(seconds + fraction / 1e6, frame[10] == OUTGOING,
                         struct.unpack_from(">H", body, 6)[0],
                         socket.inet_ntoa(body[14:18]), socket.inet_ntoa(body[24:28])))
    return found


def judge(plan, seen, sent, gateway, resolved, activated, fresh):
    """`sent`: times at which inherited packets left. `fresh`: when the state before the fresh
    connection was recorded, by the guest's clock; that connection's own ARP comes after it."""
    asked = [a for a in seen if a.outgoing and a.operation == REQUEST and a.target == gateway
             and a.t < fresh and a.t > activated]
    replies = [a for a in seen if not a.outgoing and a.operation == REPLY and a.sender == gateway
               and activated < a.t < fresh]
    left = [t for t in sent if activated < t < fresh]
    facts = {"gateway": gateway, "requests_before_fresh": len(asked),
             "senders": sorted({a.sender for a in asked}), "replies_before_fresh": len(replies),
             "first_request": asked[0].t if asked else None,
             "first_reply": replies[0].t if replies else None,
             "first_inherited_packet": left[0] if left else None,
             "resolved_before_fresh": resolved}
    if plan["self_old"] in facts["senders"]:
        return 1, "the old address is still the ARP sender; the fix did not take effect", facts
    if resolved and not left:
        return 1, "the gateway was resolved but inherited traffic did not leave; look elsewhere", facts
    if asked and not replies:
        return 1, "requests from the new address went unanswered; look elsewhere", facts
    if asked and replies and resolved and left and asked[0].t < replies[0].t <= left[0]:
        return 0, "the new address was the ARP sender, was answered, and inherited traffic followed", facts
    return 2, "the order of ARP and inherited traffic was not established", facts


def main(root):
    results, codes = {}, []
    for role, name in (("client", "plan.json"), ("server", "plan-server.json")):
        try:
            plan = json.loads((root / name).read_text())
            report = json.loads((root / "diagnostics" / "inherited" / role / "state.json").read_text())
            rows = [json.loads(line) for line in (root / f"translate-{role}.log").read_text().splitlines()
                    if line.startswith("{")]
            activated = next(row["t"] for row in rows if row["event"] == "translated")
            wire = records(root / f"wire-final-{role}.pcap")
            client = plan["self_port"] if role == "client" else plan["peer_port"]
            sent = [p.t for p in packets(wire, client) if p.src == plan["self_new"]]
            gateway, resolved = gateway_state(report)
            code, reason, facts = judge(plan, arps(records(root / f"arp-{role}.pcap")), sent,
                                        gateway, resolved, activated, report["t"])
        except (Inconclusive, OSError, ValueError, KeyError, StopIteration, struct.error) as error:
            code, reason, facts = 2, f"{type(error).__name__}: {error}", {}
        codes.append(code)
        results[role] = {"code": code, "reason": reason, **facts}
        try:
            results[role]["contrast"] = json.loads((root / f"arp-contrast-{role}.json").read_text())
        except (OSError, ValueError) as error:
            results[role]["contrast"] = str(error)
    print(json.dumps(results, indent=2))
    return 1 if 1 in codes else max(codes)


if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1])))
