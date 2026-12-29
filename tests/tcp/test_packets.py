"""Local tests for the packet judge and the guest translator, on synthetic captures."""
import contextlib
import io
import json
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

import packets as judge
import translate

OLD, NEW = ("10.64.0.4", "10.64.0.5"), ("10.70.1.11", "10.70.1.12")
PORT, C0, S0 = 40000, 2 ** 32 - 40, 5000  # the client's sequence numbers wrap early
SYN, RST, ACK = judge.SYN, judge.RST, judge.ACK


def record(t, source, target, sport, dport, seq, ack, flags, data=b"", link=judge.COOKED_V2):
    tcp = struct.pack(">HHIIBBHHH", sport, dport, seq % 2 ** 32, ack % 2 ** 32, 5 << 4, flags,
                      500, 0, 0) + data
    ip = struct.pack(">BBHHHBBH4s4s", 0x45, 0, 20 + len(tcp), 0, 0, 64, 6, 0,
                     socket.inet_aton(source), socket.inet_aton(target)) + tcp
    head = b"\x08\x00" + b"\0" * 18 if link == judge.COOKED_V2 else b"\0" * 12 + b"\x08\x00"
    frame = head + ip
    return struct.pack("<IIII", int(t), int(t % 1 * 1e6), len(frame), len(frame)) + frame


def pcap(rows, link=judge.COOKED_V2):
    return struct.pack("<IHHiIII", 0xA1B2C3D4, 2, 4, 0, 0, 262144, link) + b"".join(rows)


def message(number):
    return json.dumps({"seq": number}).encode() + b"\n"


class Talk:
    """A connection's packets, in lockstep, as one machine's capture has them."""

    def __init__(self):
        self.t, self.c, self.s, self.number, self.rows = 100.0, C0 + 1, S0 + 1, 0, []
        self.put(OLD, True, C0, 0, SYN)
        self.put(OLD, False, S0, C0 + 1, SYN | ACK)

    def put(self, pair, client, seq, ack, flags=ACK, data=b""):
        self.t += 0.01
        ends = (*pair, PORT, 9000) if client else (*pair[::-1], 9000, PORT)
        self.rows.append(record(self.t, *ends, seq, ack, flags, data))

    def send(self, pair):
        self.number += 1
        self.put(pair, True, self.c, self.s, data=message(self.number))

    def answer(self, pair):
        size = len(message(self.number))
        self.put(pair, False, self.s, self.c + size, data=message(self.number))
        self.c, self.s = self.c + size, self.s + size

    def exchange(self, pair, count):
        for _ in range(count):
            self.send(pair)
            self.answer(pair)

    def fork(self):
        other = Talk()
        other.__dict__.update(self.__dict__, rows=list(self.rows), t=self.t + 5)
        return other


class Packets(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="parallax-packets-"))
        self.addCleanup(shutil.rmtree, self.dir)
        self.talk = Talk()
        self.talk.exchange(OLD, 5)

    def verdict(self, original, fork, flight=False, queue=None, late=None,
                late_link=judge.COOKED_V2):
        plan = dict(self_old=OLD[0], self_new=NEW[0], self_port=PORT,
                    peer_old=OLD[1], peer_new=NEW[1], peer_port=9000)
        (self.dir / "plan.json").write_text(json.dumps(plan))
        for role in ("client", "server"):
            (self.dir / f"wire-original-{role}.pcap").write_bytes(pcap(original.rows))
            (self.dir / f"wire-fork-{role}.pcap").write_bytes(pcap(fork.rows))
            if late:
                (self.dir / f"wire-late-{role}.pcap").write_bytes(
                    pcap(late, late_link))
        for branch in ("original", "fork"):
            (self.dir / f"queue-{branch}.txt").write_text(
                f" 0: 0400400A:{PORT:04X} 0500400A:2328 01 {queue or 0:08X}:00000000 01:0 0\n")
        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out):
                judge.check(self.dir, flight)
        except judge.Failed as reason:
            return "FAIL", str(reason)
        except judge.Inconclusive as reason:
            return "INCONCLUSIVE", str(reason)
        return "PASS", out.getvalue()

    def branches(self):
        fork = self.talk.fork()
        self.talk.exchange(OLD, 5)
        return self.talk, fork

    def flight(self):
        """The client has sent message 6, and nobody has acknowledged it, at the capture."""
        self.talk.send(OLD)
        fork = self.talk.fork()
        self.talk.answer(OLD)
        self.talk.exchange(OLD, 3)
        return self.talk, fork

    def test_inherited_connection_that_carries_on_passes(self):
        original, fork = self.branches()
        fork.exchange(NEW, 5)
        self.assertEqual(self.verdict(original, fork)[0], "PASS")

    def test_new_handshake_fails(self):
        original, fork = self.branches()
        fork.put(NEW, True, 77, 0, SYN)
        fork.exchange(NEW, 5)
        self.assertEqual(self.verdict(original, fork)[0], "FAIL")

    def test_reset_fails(self):
        original, fork = self.branches()
        fork.exchange(NEW, 2)
        fork.put(NEW, False, fork.s, fork.c, RST | ACK)
        self.assertEqual(self.verdict(original, fork)[0], "FAIL")

    def test_silent_fork_fails(self):
        original, fork = self.branches()
        self.assertEqual(self.verdict(original, fork)[0], "FAIL")

    def test_gap_fails_unless_the_capture_was_interrupted(self):
        original, fork = self.branches()
        history = len(fork.rows)
        fork.exchange(NEW, 5)
        del fork.rows[history:history + 2]
        self.assertEqual(self.verdict(original, fork)[0], "FAIL")
        self.verdict(original, fork, late=fork.rows[-1:])
        ran = subprocess.run([sys.executable, judge.__file__, str(self.dir)], capture_output=True)
        self.assertEqual(ran.returncode, 2, ran.stdout)

    def test_fork_capture_can_come_from_the_late_file(self):
        original, fork = self.branches()
        whole = fork.fork()
        whole.exchange(NEW, 5)
        late = [row[:16] + b"\0" * 12 + row[34 - 18:18] + row[36:] for row in
                whole.rows[len(fork.rows):]]
        late = [struct.pack("<II", *struct.unpack_from("<II", row)) + struct.pack(
            "<II", len(row) - 16, len(row) - 16) + row[16:] for row in late]
        self.assertEqual(self.verdict(original, fork, late=late, late_link=judge.ETHERNET)[0], "PASS")

    def test_untranslated_packets_fail_a_held_fork(self):
        original, fork = self.branches()
        fork.put(OLD, True, fork.c, fork.s, data=message(6))
        fork.exchange(NEW, 5)
        self.assertEqual(self.verdict(original, fork)[0], "FAIL")

    def test_unacknowledged_data_that_is_sent_again_passes_in_flight(self):
        original, fork = self.flight()
        fork.put(OLD, True, fork.c, fork.s, data=message(6))  # before translation: allowed here
        fork.put(NEW, True, fork.c, fork.s, data=message(6))
        fork.answer(NEW)
        fork.exchange(NEW, 5)
        result, text = self.verdict(original, fork, True, len(message(6)))
        self.assertEqual(result, "PASS", text)
        self.assertIn("ESTABLISHED", text)

    def test_streaming_with_nothing_in_flight_is_inconclusive(self):
        original, fork = self.branches()
        fork.exchange(NEW, 5)
        self.assertEqual(self.verdict(original, fork)[0], "PASS")
        self.assertEqual(self.verdict(original, fork, True)[0], "INCONCLUSIVE")

    def test_kernel_and_packets_disagreeing_is_inconclusive(self):
        original, fork = self.flight()
        fork.put(NEW, True, fork.c, fork.s, data=message(6))
        fork.answer(NEW)
        fork.exchange(NEW, 5)
        self.assertEqual(self.verdict(original, fork, True, 3)[0], "INCONCLUSIVE")

    def test_established_in_flight_data_that_is_lost_fails(self):
        original, fork = self.flight()
        fork.put(NEW, True, fork.c, fork.s, data=message(6))
        self.assertEqual(self.verdict(original, fork, True, len(message(6)))[0], "FAIL")

    def test_gate_opens_only_when_the_kernel_agrees(self):
        path, out = self.dir / "live.pcap", self.dir / "queue"
        self.talk.send(OLD)
        path.write_bytes(pcap(self.talk.rows))
        with self.assertRaises(judge.Inconclusive):  # this kernel has no such socket
            judge.gate(path, PORT, out, seconds=0.2)
        self.assertFalse(out.exists())


class Translate(unittest.TestCase):
    PLAN = dict(self_old=OLD[0], self_new=NEW[0], self_port=PORT,
                peer_old=OLD[1], peer_new=NEW[1], peer_port=9000)

    def test_event_wakes_it_and_only_the_planned_address_counts(self):
        address = [OLD[0]]
        near, far = socket.socketpair()
        self.addCleanup(near.close)
        self.addCleanup(far.close)

        def change(to):
            address[0] = to
            far.send(b"event")
        threading.Timer(0.1, change, (None,)).start()  # init first takes the old address away
        threading.Timer(0.2, change, (NEW[0],)).start()
        now, changed = translate.wait_for(NEW[0], lambda: address[0], near, patience=30)
        self.assertEqual(now, NEW[0])
        self.assertIsNotNone(changed)

    def test_rules_match_one_connection_and_the_guard_only_drops(self):
        text = translate.rules(self.PLAN)
        self.assertIn("ip saddr 10.70.1.12 ip daddr 10.70.1.11 tcp sport 9000 tcp dport 40000 "
                      "counter ip saddr set 10.64.0.5 ip daddr set 10.64.0.4", text)
        self.assertIn("ip saddr 10.64.0.4 ip daddr 10.64.0.5 tcp sport 40000 tcp dport 9000 "
                      "counter ip saddr set 10.70.1.11 ip daddr set 10.70.1.12", text)
        self.assertNotIn(OLD[0], translate.guard(self.PLAN))
        self.assertIn("counter drop", translate.guard(self.PLAN))


if __name__ == "__main__":
    unittest.main()
