import socket
import struct
import unittest

from arp import Arp, arps, judge

PLAN = dict(self_old="10.64.0.4", self_new="10.70.2.11")
GATEWAY = "10.64.0.1"


def request(t, sender):
    return Arp(t, True, 1, sender, GATEWAY)


def reply(t):
    return Arp(t, False, 2, GATEWAY, PLAN["self_new"])


class ArpEvidence(unittest.TestCase):
    def code(self, seen, sent, resolved=True):
        return judge(PLAN, seen, sent, GATEWAY, resolved, activated=10, fresh=60)[0]

    def test_new_sender_answered_then_inherited_traffic(self):
        self.assertEqual(self.code([request(11, "10.70.2.11"), reply(11.1)], [11.2]), 0)

    def test_old_sender_means_the_fix_did_not_take_effect(self):
        self.assertEqual(self.code([request(11, "10.64.0.4")], [], resolved=False), 1)

    def test_other_causes_are_not_attributed_to_the_sender(self):
        self.assertEqual(self.code([request(11, "10.70.2.11"), reply(11.1)], []), 1)
        self.assertEqual(self.code([request(11, "10.70.2.11")], [], resolved=False), 1)

    def test_resolution_by_the_fresh_connection_does_not_count(self):
        self.assertEqual(self.code([request(61, "10.70.2.11"), reply(61.1)], [61.2], resolved=False), 2)

    def test_missing_requests_are_inconclusive(self):
        self.assertEqual(self.code([], [11.2]), 2)

    def test_reads_cooked_captures(self):
        head = struct.pack(">HHIHBB8s", 0x0806, 0, 5, 1, 4, 6, bytes(8))
        body = (struct.pack(">HHBBH", 1, 0x0800, 6, 4, 1) + bytes(6) + socket.inet_aton("10.70.2.11")
                + bytes(6) + socket.inet_aton(GATEWAY))
        record = struct.pack("<IIII", 11, 500000, 48, 48) + head + body
        self.assertEqual(arps([(276, record)]), [request(11.5, "10.70.2.11")])


if __name__ == "__main__":
    unittest.main()
