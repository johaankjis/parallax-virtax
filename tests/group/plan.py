"""What the three-guest experiment consists of, and pure functions over its evidence."""
import ipaddress
import json
import struct
from collections import namedtuple

Flow = namedtuple("Flow", "id client server port")  # port: the client's, 0 for any
NODES = ("a", "b", "c")
PORT, PENDING_PORT = 9000, 9100
# Every pair of guests, several connections to one peer, one client port to two peers, and
# connections in both directions between a and c and between b and c.
FLOWS = (Flow("ab1", "a", "b", 40001), Flow("ab2", "a", "b", 0), Flow("ac1", "a", "c", 40001),
         Flow("bc1", "b", "c", 0), Flow("ca1", "c", "a", 0), Flow("cb1", "c", "b", 0))
FORK_RANGE = "10.70.32.0/24"
FORKS = {"a": "10.70.32.11", "b": "10.70.32.12", "c": "10.70.32.13"}
BRANCHES = ("original", "fork")
ROLES = ("client", "server")
GIB = 2 ** 30
NEW_GUESTS, GUEST_MEMORY, GUEST_CPUS = 6, 512 * 2 ** 20, 1
PEAK = {"guests": 8, "memory": 7 * GIB, "cpus": 10}


def host(node):
    return "node-" + node


def rows(text):
    """Whole JSON lines only: a live log may be copied in the middle of its last one."""
    return [json.loads(line) for line in text[:text.rfind("\n") + 1].splitlines() if line.startswith("{")]


def established(tables, own, peers):
    """Connections with other members, read from /proc/net/tcp and tcp6 independently of the agent:
    {(local port, peer name, peer port): inode}."""
    def endpoint(text):
        address, port = text.split(":")
        if len(address) == 32:
            if not address.startswith("0000000000000000FFFF0000"):
                return None, 0
            address = address[24:]
        return str(ipaddress.IPv4Address(struct.pack("<I", int(address, 16)))), int(port, 16)
    names, found = {address: name for name, address in peers.items()}, {}
    for table in tables:
        for line in table.splitlines()[1:]:
            fields = line.split()
            (local, port), (peer, peer_port) = endpoint(fields[1]), endpoint(fields[2])
            if fields[3] == "01" and local == own and peer in names:
                found[port, names[peer], peer_port] = int(fields[9])
    return found


def listed(status):
    return {(f["local_port"], f["peer"], f["peer_port"]): f["inode"] for f in status["flows"]}


def unmirrored(statuses):
    """Connections that only one end lists. {} when both ends of every connection agree."""
    ends = {(node, local, peer, remote) for node, status in statuses.items()
            for local, peer, remote in listed(status)}
    return sorted(end for end in ends if (end[2], end[3], end[0], end[1]) not in ends)


def server_view(text, connections):
    """A shared server's log as if it had served only these connections, for the accepted
    verifier, which knows one connection. Who else connected is checked on the whole log."""
    keep = []
    for line in text[:text.rfind("\n") + 1].splitlines():
        row = json.loads(line)
        if row["event"] == "listen" or row.get("connection") in connections:
            keep.append(line)
    return "".join(line + "\n" for line in keep)


def accepted(text):
    return [row["connection"] for row in rows(text) if row["event"] == "accept"]


def capture_of(data, ports, addresses):
    """The records of one connection from a capture of all, byte for byte and in order. A packet
    with one old and one new address is kept: it would be a fault, and the verifier looks for it."""
    kept, at, link = [data[:24]], 24, struct.unpack_from("<I", data, 20)[0]
    head = {1: 14, 276: 20}[link]
    while at + 16 <= len(data):
        size = struct.unpack_from("<I", data, at + 8)[0]
        if at + 16 + size > len(data):
            break
        record = data[at:at + 16 + size]
        at += 16 + size
        ip = record[16 + head:]
        if len(ip) < 24 or ip[0] >> 4 != 4 or ip[9] != 6:
            continue
        ends = {str(ipaddress.IPv4Address(ip[12:16])), str(ipaddress.IPv4Address(ip[16:20]))}
        pair = set(struct.unpack_from(">HH", ip, (ip[0] & 15) * 4))
        if pair == set(ports) and ends <= set(addresses):
            kept.append(record)
    return b"".join(kept)


def peak(machines):
    """Configured allocation with all six new guests beside the machines there already."""
    here = [m for m in machines if m["phase"] not in ("stopped", "hibernated")]
    return {"guests": len(here) + NEW_GUESTS,
            "memory": sum(m["shape"]["memory"] for m in here) + NEW_GUESTS * GUEST_MEMORY,
            "cpus": sum(m["shape"]["cpus"] for m in here) + NEW_GUESTS * GUEST_CPUS}


def leftovers(before, now, tag):
    """What this run made: absent before, and carrying its unique tag and name. All three."""
    return [item["id"] for item in now if item["id"] not in before
            and tag in item.get("tags", []) and item.get("name", "").startswith(tag)]


def arp_verdict(seen, gateway, activated, new, resolved):
    """`seen`: a fork's own ARP since the capture. Announcements of an address, which ask for
    themselves, and requests from before activation may still carry the old one."""
    asked = [a for a in seen if a.outgoing and a.operation == 1 and a.target == gateway]
    replies = [a for a in seen if not a.outgoing and a.operation == 2 and a.sender == gateway]
    wrong = {a.sender for a in asked if a.t > activated} - {new}
    if wrong:
        return "FAIL", f"after activation the gateway was asked for from {sorted(wrong)}, not {new}"
    good = [a for a in asked if a.sender == new]
    detail = f"{len(good)} requests from {new}, {len(replies)} replies, gateway resolved: {resolved}"
    return ("PASS" if good and replies and resolved else "INCONCLUSIVE"), detail


def overall(checks):
    """FAIL needs valid evidence of wrong behaviour; anything not established is INCONCLUSIVE."""
    results = {check["result"] for check in checks}
    if not results or "INCONCLUSIVE" in {c["result"] for c in checks if c.get("control")}:
        return "INCONCLUSIVE"
    return "FAIL" if "FAIL" in results else "INCONCLUSIVE" if "INCONCLUSIVE" in results else "PASS"
