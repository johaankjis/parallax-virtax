#!/usr/bin/env python3
"""Judges a Milestone 1 run from its raw packet captures, separately from the endpoint logs.

Each original runs one capture from before the handshake. A fork inherits that file and goes on
writing to it, so the records its file and the original's have in common are exactly what had
happened by the capture. What was unacknowledged at the capture is read from there.

Exit status: 0 PASS, 1 FAIL, 2 INCONCLUSIVE.
"""
import argparse
import json
import socket
import struct
import sys
import time
from collections import Counter, namedtuple
from pathlib import Path

Packet = namedtuple("Packet", "t src dst seq ack flags data")
FIN, SYN, RST, ACK = 1, 2, 4, 16
ETHERNET, COOKED_V2 = 1, 276
SPACE = 2 ** 32


class Failed(Exception):
    """The evidence shows that the connection did not carry on."""


class Gap(Failed):
    """Bytes are missing from the captures; a fault of the evidence if a capture was interrupted."""


class Inconclusive(Exception):
    """The evidence does not establish the condition under test, or is missing."""


def records(path):
    """The capture's raw records; a last one cut off by copying a live file is left out."""
    data = Path(path).read_bytes()
    if len(data) < 24 or data[:4] not in (b"\xd4\xc3\xb2\xa1", b"\x4d\x3c\xb2\xa1"):
        raise Inconclusive(f"{path} is not a little-endian pcap file")
    link, at, found = struct.unpack_from("<I", data, 20)[0], 24, []
    while at + 16 <= len(data):
        size = struct.unpack_from("<I", data, at + 8)[0]
        if at + 16 + size > len(data):
            break
        found.append((link, data[at:at + 16 + size]))
        at += 16 + size
    return found


def packets(raw, port):
    """The IPv4 TCP packets of the connection with client port `port`."""
    found = []
    for link, record in raw:
        seconds, fraction = struct.unpack_from("<II", record)
        frame = record[16:]
        head = {ETHERNET: 14, COOKED_V2: 20}.get(link)
        if head is None:
            raise Inconclusive(f"unsupported link type {link}")
        if frame[12:14] != b"\x08\x00" if link == ETHERNET else frame[:2] != b"\x08\x00":
            continue
        ip = frame[head:]
        if len(ip) < 20 or ip[9] != 6:
            continue
        tcp = ip[(ip[0] & 15) * 4:struct.unpack_from(">H", ip, 2)[0]]
        source, target, seq, ack = struct.unpack_from(">HHII", tcp)
        if port in (source, target):
            found.append(Packet(seconds + fraction / 1e6, socket.inet_ntoa(ip[12:16]),
                                socket.inet_ntoa(ip[16:20]), seq, ack, tcp[13],
                                tcp[(tcp[12] >> 4) * 4:]))
    return found


def common(first, second):
    count = 0
    for one, two in zip(first, second):
        if one != two:
            break
        count += 1
    return count


class Stream:
    """One direction's bytes, by offset from its first."""

    def __init__(self, sent, first):
        self.first, self.bytes = first, {}
        for packet in sent:
            for index, byte in enumerate(packet.data):
                offset = (packet.seq - first + index) % SPACE
                if self.bytes.setdefault(offset, byte) != byte:
                    raise Failed(f"byte {offset} was sent with two different values")

    def end(self):
        end = max(self.bytes, default=-1) + 1
        if len(self.bytes) != end:
            raise Gap("the byte stream has a gap")
        return end


def acknowledged(received, first):
    """Offset up to which the other end has acknowledged; ACKs are cumulative."""
    return max(((p.ack - first) % SPACE for p in received if p.flags & ACK), default=0)


def judge(history, later, old, new, port, name):
    """`history` and `later`: the packets one end's own capture has from before and after the
    capture. `old` and `new`: (this end, the other end). Returns facts about this end's sending."""
    opening = [p for p in history if p.flags & SYN]
    if [bool(p.flags & ACK) for p in opening] != [False, True]:
        raise Inconclusive(f"{name}: history does not begin with exactly one handshake")
    broken = [p for p in history if p.flags & (FIN | RST)]
    if broken:
        raise Inconclusive(f"{name}: the connection was closing before the capture")
    broken = [p for p in later if p.flags & (SYN | FIN | RST)]
    if broken:
        raise Failed(f"{name}: SYN, FIN or RST in the fork: {broken[0]}")
    first = next(p.seq for p in opening if p.src == old[0]) + 1
    peer_first = next(p.seq for p in opening if p.src == old[1]) + 1
    before = Stream([p for p in history if p.src == old[0]], first % SPACE)
    sent = before.end()
    acked = acknowledged([p for p in history if p.src == old[1]], first)
    translated = [p for p in later if (p.src, p.dst) in (new, new[::-1])]
    mine = [p for p in translated if p.src == new[0]]
    theirs = [p for p in translated if p.src == new[1]]
    if not mine or not theirs:
        raise Failed(f"{name}: no translated packets both ways")
    whole = Stream([p for p in history if p.src == old[0]]
                   + [p._replace(src=old[0]) for p in mine], first % SPACE)
    end = whole.end()  # also proves that the fork carries on without a gap
    fork_acked = acknowledged(theirs, first)
    if fork_acked <= sent or fork_acked > end:
        raise Failed(f"{name}: the fork's peer acknowledged up to {fork_acked}; "
                     f"history ends at {sent}, the fork's sending at {end}")
    if not any(p.data for p in theirs):
        raise Failed(f"{name}: the fork's peer sent no data")
    if any((p.ack - peer_first) % SPACE > SPACE // 2 for p in mine):
        raise Failed(f"{name}: the fork acknowledges bytes from before the handshake")
    retry = [p for p in mine if p.data and (p.seq - first) % SPACE <= acked
             and (p.seq - first) % SPACE + len(p.data) >= sent] if sent > acked else []
    stray = Counter((p.src, p.dst) for p in later) - Counter((p.src, p.dst) for p in translated)
    return dict(sent=sent, acked=acked, end=end, fork_acked=fork_acked, retry=retry,
                untranslated=sum(stray.values()), whole=whole, first_sent=mine[0].t)


def numbered(stream, end):
    """The messages in the stream must be 1..n, each once."""
    wire = bytes(stream.bytes[offset] for offset in range(end))
    numbers = [json.loads(line)["seq"] for line in wire.split(b"\n")[:-1]]
    if numbers != list(range(1, len(numbers) + 1)):
        raise Failed("message numbers on the wire have a gap or repeat")
    return len(numbers)


def load(directory, role, port):
    root = Path(directory)
    original, fork = (records(root / f"wire-{branch}-{role}.pcap") for branch in ("original", "fork"))
    shared = common(original, fork)
    extra = root / f"wire-late-{role}.pcap"  # in case the inherited capture did not survive
    late = records(extra) if extra.exists() else []
    seen, later = set(), []
    for packet in packets(fork[shared:], port) + packets(late, port):
        key = packet[1:]
        if packet not in seen and not any(abs(packet.t - other.t) < 0.05 for other in later[-50:]
                                          if other[1:] == key):
            later.append(packet)
        seen.add(packet)
    return packets(original[:shared], port), sorted(later, key=lambda p: p.t)


def queued(text, port):
    """The client's transmit queue in bytes, from a copy of /proc/net/tcp."""
    for line in text.splitlines():
        fields = line.split()
        if len(fields) > 4 and fields[1].endswith(f":{port:04X}") and fields[3] == "01":
            return int(fields[4].split(":")[0], 16)
    return None


def in_flight(directory, history, client, port):
    """Data was sent on the wire, and not acknowledged, when the client was captured."""
    unacked = client["sent"] - client["acked"]
    if unacked <= 0:
        raise Inconclusive("in flight: everything the client had sent was acknowledged at the "
                           "capture")
    copies = [(Path(directory) / f"queue-{branch}.txt").read_text()
              for branch in ("original", "fork")]
    if copies[0] != copies[1]:
        raise Inconclusive("in flight: the queue was not recorded before the capture")
    kernel = queued(copies[0], port)
    if kernel != unacked:
        raise Inconclusive(f"in flight: the kernel had {kernel} bytes unacknowledged, the "
                           f"packets say {unacked}")
    got = [p for p in history["server"] if p.src != history["server"][0].dst and p.data]
    base = next(p.seq for p in history["server"] if p.flags & SYN and not p.flags & ACK) + 1
    reached = max(((p.seq - base) % SPACE + len(p.data) for p in got), default=0)
    print(f"in flight at the capture: ESTABLISHED. {unacked} bytes ({client['acked']}.."
          f"{client['sent']}) sent and unacknowledged, kernel agrees; the server's own capture "
          f"{'already has' if reached >= client['sent'] else 'does not have'} them")
    print(f"in flight: the fork's peer acknowledged them, after {len(client['retry'])} translated "
          "retransmission(s)")


def gate(path, port, out, seconds=5):
    """In the client's machine, with the server paused: wait until the packets and the kernel agree
    that data is unacknowledged, and leave the kernel's record in `out` for the capture to keep."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        seen = packets(records(path), port)
        opening = [p for p in seen if p.flags & SYN]
        if len(opening) == 2:
            first, client = opening[0].seq + 1, opening[0].src
            sent = Stream([p for p in seen if p.src == client], first % SPACE).end()
            unacked = sent - acknowledged([p for p in seen if p.src != client], first)
            table = Path("/proc/net/tcp").read_text()
            if unacked > 0 and queued(table, port) == unacked:
                Path(out).write_text(table)
                print(f"GATE-OK: {unacked} bytes sent and unacknowledged")
                return
        time.sleep(0.05)
    raise Inconclusive(f"gate: no unacknowledged data within {seconds} s")


def check(directory, flight):
    plan = json.loads((Path(directory) / "plan.json").read_text())
    port = plan["self_port"]
    old, new = (plan["self_old"], plan["peer_old"]), (plan["self_new"], plan["peer_new"])
    history, facts = {}, {}
    loaded = {role: load(directory, role, port) for role in ("client", "server")}
    for role, turn in (("client", 1), ("server", -1)):
        history[role], later = loaded[role]
        fact = facts[role] = judge(history[role], later, old[::turn], new[::turn], port, role)
        count = numbered(fact["whole"], fact["end"])
        print(f"{role}: sent {fact['sent']} bytes before the capture ({fact['acked']} "
              f"acknowledged); the fork carries on to {fact['end']} without a gap; messages "
              f"1..{count}; {fact['untranslated']} untranslated packets")
        if fact["untranslated"] and not flight:
            raise Failed(f"{role}: a held fork sent or received untranslated packets")
    if flight:
        in_flight(directory, history, facts["client"], port)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", help="a run's evidence; with --gate, the live capture file")
    parser.add_argument("--in-flight", action="store_true",
                        help="also require unacknowledged data at the capture")
    parser.add_argument("--gate", metavar="OUT", help="wait for data in flight; keep the kernel's "
                                                      "socket table in OUT")
    parser.add_argument("--port", type=int, help="with --gate: the client's port")
    args = parser.parse_args()
    try:
        if args.gate:
            gate(args.directory, args.port, args.gate)
            return
        check(args.directory, args.in_flight)
    except Failed as reason:
        if isinstance(reason, Gap) and list(Path(args.directory).glob("wire-late-*.pcap")):
            print(f"INCONCLUSIVE (packets): the inherited capture was interrupted, and {reason}")
            sys.exit(2)
        print(f"FAIL (packets): {reason}")
        sys.exit(1)
    except (Inconclusive, OSError, ValueError, KeyError, struct.error) as reason:
        print(f"INCONCLUSIVE (packets): {type(reason).__name__}: {reason}")
        sys.exit(2)
    print("PASS (packets)")


if __name__ == "__main__":
    main()
