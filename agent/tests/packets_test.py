"""Compile the actual classifier for native execution. Recompute checksums from scratch."""
import ctypes as c
import pathlib
import socket
import struct
import subprocess
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
OLD, PEER, NEW, REMOTE = map(socket.inet_aton, ("10.64.0.4", "10.64.0.5", "10.70.1.11", "10.70.1.12"))
PORT = 40001


def folded(data):
    data += bytes(len(data) % 2)
    value = sum(x for x, in struct.iter_unpack("!H", data))
    while value >> 16:
        value = (value & 65535) + (value >> 16)
    return value


def packet(src, dst, sport, dport, partial=False, options=b"", flags=0x18, frag=0):
    tcp = struct.pack("!HHIIBBHHH", sport, dport, 1234, 5678, 0x50, flags, 4567, 0, 0) + b"odd payload"
    pseudo = src + dst + struct.pack("!HH", 6, len(tcp))
    check = folded(pseudo) if partial else 65535 - folded(pseudo + tcp)
    tcp = tcp[:16] + struct.pack("!H", check) + tcp[18:]
    ip = struct.pack("!BBHHHBBH", 0x45 + len(options)//4, 0, 20 + len(options) + len(tcp),
                     99, frag, 64, 6, 0) + src + dst + options
    ip = ip[:10] + struct.pack("!H", 65535 - folded(ip)) + ip[12:]
    return bytes(12) + b"\x08\x00" + ip + tcp


class Classifier(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with tempfile.TemporaryDirectory() as td:
            lib = pathlib.Path(td) / "test.so"
            subprocess.run(["clang-14", "-shared", "-nostdlib", "-fuse-ld=lld", "-fPIC",
                            "-DNATIVE_TEST", "-I", HERE, "-O2", HERE.parent/"ebpf/translate.c",
                            "-o", lib], check=True)
            cls.lib = c.CDLL(str(lib))
        plan = OLD + PEER + NEW + REMOTE + struct.pack("!HH", PORT, 9000)
        (c.c_ubyte * 20).in_dll(cls.lib, "PLAN")[:] = plan

    def run_packet(self, data, ingress=False, mode=1, partial=False, fail=False):
        for key, value in dict(MODE=mode, partial=partial, fail_store=fail, packet_len=len(data)).items():
            c.c_uint.in_dll(self.lib, key).value = value
        buf = c.create_string_buffer(data, len(data))
        action = (self.lib.receive if ingress else self.lib.send_packet)(buf)
        return action, buf.raw

    def test_both_directions_complete_and_partial(self):
        for partial in (False, True):
            for options in (b"", b"\x01" * 12):
                for ingress, src, dst, new_src, new_dst, s, d in (
                    (False, OLD, PEER, NEW, REMOTE, PORT, 9000),
                    (True, REMOTE, NEW, PEER, OLD, 9000, PORT)):
                    data = packet(src, dst, s, d, partial, options)
                    expected = packet(new_src, new_dst, s, d, partial, options)
                    self.assertEqual(self.run_packet(data, ingress, partial=partial), (0, expected))

    def test_gate_and_failures(self):
        for incoming, data in [(True, packet(REMOTE, NEW, 9000, PORT)), (False, packet(OLD, PEER, PORT, 9000))]:
            self.assertEqual(self.run_packet(data, incoming, mode=0), (2, data))
            self.assertEqual(self.run_packet(data, incoming, fail=True)[0], 2)
            self.assertEqual(self.run_packet(data[:45], incoming)[0], 2)
        self.assertEqual(self.run_packet(packet(OLD, PEER, PORT, 9000, frag=0x2000))[0], 2)

    def test_new_connections_and_other_peers_pass(self):
        for incoming, data in [(True, packet(REMOTE, NEW, 9000, PORT+1)),
                               (False, packet(NEW, REMOTE, PORT+1, 9000, flags=2)),
                               (True, packet(OLD, NEW, 9000, PORT))]:
            for mode in (0, 1):
                self.assertEqual(self.run_packet(data, incoming, mode), (0, data))

    def test_exact_wire_tuple_collision_drops(self):
        for incoming, data in [(True, packet(REMOTE, NEW, 9000, PORT, flags=2)),
                               (False, packet(NEW, REMOTE, PORT, 9000, flags=2))]:
            self.assertEqual(self.run_packet(data, incoming), (2, data))


if __name__ == "__main__":
    unittest.main()
