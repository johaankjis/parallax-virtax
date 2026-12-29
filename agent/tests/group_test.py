"""Compile the group classifier for native execution; checksums are recomputed from scratch."""
import ctypes as c
import pathlib
import socket
import struct
import subprocess
import tempfile
import unittest

from packets_test import HERE, packet

A, B, C, A2, B2, C2, OUT = map(socket.inet_aton, (
    "10.64.0.4", "10.64.0.5", "10.64.0.6", "10.70.2.11", "10.70.2.12", "10.70.2.13", "1.1.1.1"))
PASS, DROP, LOST, SYN = 0, 2, 7, 2
NAMES = "rx tx gated collisions errors fresh unplanned malformed".split()
# This guest is A: two connections to B, one with the same client port to C, and one from C.
FLOWS = [(B, B2, 40001, 9000), (B, B2, 40002, 9000), (C, C2, 40001, 9000), (C, C2, 9000, 40001)]


class Group(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with tempfile.TemporaryDirectory() as td:
            lib = pathlib.Path(td) / "group.so"
            subprocess.run(["clang-14", "-shared", "-nostdlib", "-fuse-ld=lld", "-fPIC",
                            "-DNATIVE_TEST", "-I", HERE, "-O2", HERE.parent / "ebpf/group.c",
                            "-o", lib], check=True)
            cls.lib = c.CDLL(str(lib))

    def setUp(self):
        self.put("SELF", A + A2)
        self.put("PEERS", b"".join(ip + struct.pack("=I", kind) for ip, kind in
                                   ((B, 1), (B2, 2), (C, 1), (C2, 2))))
        entries = [entry for old, new, local, peer in FLOWS for entry in
                   ((old, new, local, peer), (new, old, local, peer))]
        self.put("FLOWS", b"".join(key + struct.pack("!HH", local, peer) + other + bytes(12)
                                   for key, other, local, peer in entries))
        self.put("STATS", bytes(64))

    def put(self, name, data):
        (c.c_ubyte * len(data)).in_dll(self.lib, name)[:] = data

    def send(self, data, ingress=False, mode=1, partial=False, fail=False, sender=None, kind=1):
        for key, value in dict(MODE=mode, partial=partial, fail_store=fail, packet_len=len(data)).items():
            c.c_uint.in_dll(self.lib, key).value = value
        c.c_uint.in_dll(self.lib, "owned").value = sender is not None
        self.put("SENDER", struct.pack("=5I2I", *5 * [0], *(sender or (0, 0))))
        self.put("OWNER", struct.pack("=3I", 0, 2, kind))  # 1: a stream socket, 3: a raw one
        before = self.counters()
        buf = c.create_string_buffer(data, len(data))
        action = (self.lib.receive if ingress else self.lib.send_packet)(buf)
        counted = {n: v - before[n] for n, v in self.counters().items() if v != before[n]}
        return action, buf.raw, counted

    def counters(self):
        return dict(zip(NAMES, (c.c_uint64 * 8).in_dll(self.lib, "STATS")))

    def test_every_flow_is_translated_to_its_own_peer(self):
        for partial in (False, True):
            for old, new, local, peer in FLOWS:
                out = self.send(packet(A, old, local, peer, partial), partial=partial)
                self.assertEqual(out, (PASS, packet(A2, new, local, peer, partial), {"tx": 1}))
                back = self.send(packet(new, A2, peer, local, partial), True, partial=partial)
                self.assertEqual(back, (PASS, packet(old, A, peer, local, partial), {"rx": 1}))

    def test_packets_are_counted_per_flow(self):
        self.send(packet(A, B, 40001, 9000))
        self.send(packet(A, B, 40001, 9000))
        self.send(packet(C2, A2, 9000, 40001), True)
        raw = bytes((c.c_ubyte * (24 * 8)).in_dll(self.lib, "FLOWS"))
        self.assertEqual([struct.unpack_from("=Q", raw, at * 24 + 16)[0] for at in range(8)],
                         [2, 0, 0, 0, 0, 1, 0, 0])

    def test_fresh_connections_pass_unchanged(self):
        for data, ingress in ((packet(A2, B2, 40003, 9000, flags=SYN), False),
                              (packet(B2, A2, 9000, 40003), True),
                              (packet(C2, A2, 40002, 9000, flags=SYN), True),
                              # Inherited from B on 40002, so free towards C.
                              (packet(A2, C2, 40002, 9000, flags=SYN), False)):
            self.assertEqual(self.send(data, ingress), (PASS, data, {"fresh": 1}))

    def test_reuse_of_an_inherited_tuple_is_dropped(self):
        for data, ingress in ((packet(A2, B2, 40001, 9000, flags=SYN), False),
                              (packet(A2, B2, 40001, 9000), False),
                              (packet(B2, A2, 9000, 40001, flags=SYN), True),
                              (packet(A, B, 40001, 9000, flags=SYN), False)):
            self.assertEqual(self.send(data, ingress), (DROP, data, {"collisions": 1}))

    def test_nothing_mixes_a_fork_with_its_original(self):
        for data, ingress in ((packet(A, B, 40009, 9000), False),    # not inherited
                              (packet(A, B2, 40001, 9000), False),   # old to new
                              (packet(A2, B, 40001, 9000), False),   # new to old
                              (packet(A, OUT, 40001, 443), False),   # inherited, outside
                              (packet(B, A, 9000, 40001), True),
                              (packet(B, A2, 9000, 40001), True)):
            self.assertEqual(self.send(data, ingress), (DROP, data, {"unplanned": 1}))

    def test_closed_gate_holds_the_whole_group_and_nothing_else(self):
        for local, peers in ((A, (B, C)), (A2, (B2, C2))):
            for peer in peers:
                for flags in (SYN, 0x10, 0x11, 4):
                    for data, ingress in ((packet(local, peer, 50000, 7, flags=flags), False),
                                          (packet(peer, local, 7, 50000, flags=flags), True)):
                        self.assertEqual(self.send(data, ingress, mode=0),
                                         (DROP if ingress else LOST, data, {"gated": 1}))
        for data, ingress in ((packet(A, OUT, 50000, 443), False), (packet(OUT, A, 443, 50000), True)):
            self.assertEqual(self.send(data, ingress, mode=0), (PASS, data, {}))

    def test_a_closed_gate_refuses_only_retransmissions(self):
        """A refused first attempt or probe makes TCP give up after 8 seconds."""
        data = packet(A, B, 40001, 9000)
        seq = struct.unpack_from("!I", data, 14 + (data[14] & 15) * 4 + 4)[0]
        at = lambda *offsets: tuple((seq + o) % 2 ** 32 for o in offsets)
        for name, (next_, unacked), action in (("first attempt or pure ACK", at(0, 0), LOST),
                                               ("first attempt, more in flight", at(0, -900), LOST),
                                               ("window or keepalive probe", at(1, 1), LOST),
                                               ("oldest segment again", at(700, 0), DROP),
                                               ("a later segment again", at(700, -500), DROP)):
            with self.subTest(name):
                self.assertEqual(self.send(data, mode=0, sender=(next_, unacked)), (action, data, {"gated": 1}))
        self.assertEqual(self.send(data, sender=at(700, 0))[0], PASS)
        again = packet(A, B, 50000, 9000, flags=SYN)
        self.assertEqual(self.send(again, mode=0, sender=at(1, 0)), (LOST, again, {"gated": 1}))
        # The kernel's own replies leave through a raw socket, which has no such state to compare.
        self.assertEqual(self.send(data, mode=0, sender=at(700, 0), kind=3), (LOST, data, {"gated": 1}))

    def test_other_traffic_is_left_alone(self):
        udp = bytearray(packet(A, B, 40001, 9000))
        udp[23] = 17
        for data in (bytes(udp), packet(A2, OUT, 40001, 443), packet(OUT, B, 1, 2),
                     bytes(12) + b"\x08\x06" + bytes(28)):
            self.assertEqual(self.send(data), (PASS, data, {}))

    def test_bad_packets_fail_closed(self):
        good = packet(A, B, 40001, 9000)
        self.assertEqual(self.send(good[:45])[::2], (DROP, {"malformed": 1}))
        self.assertEqual(self.send(packet(A, B, 40001, 9000, frag=0x2000))[::2], (DROP, {"malformed": 1}))
        self.assertEqual(self.send(good, fail=True)[::2], (DROP, {"errors": 1}))
        self.assertEqual(self.send(good[:20])[::2], (DROP, {"errors": 1}))

    def test_a_removed_flow_frees_its_tuple(self):
        self.put("FLOWS", bytes(24 * 8))
        fresh = packet(A2, B2, 40001, 9000, flags=SYN)
        self.assertEqual(self.send(fresh), (PASS, fresh, {"fresh": 1}))
        old = packet(A, B, 40001, 9000)
        self.assertEqual(self.send(old), (DROP, old, {"unplanned": 1}))


if __name__ == "__main__":
    unittest.main()
