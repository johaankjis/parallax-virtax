"""python3 -m unittest discover -s tests/group

The tamper tests need one complete run, PARALLAX_GROUP_RUN=<directory>: each damages a copy in one
way and requires the judge to notice in the right place.
"""
import contextlib
import io
import json
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from collections import namedtuple
from pathlib import Path
from unittest import mock

sys.path[:0] = [str(Path(__file__).parent), str(Path(__file__).parents[1] / "tcp")]
import guest  # noqa: E402
import live_group  # noqa: E402
import plan  # noqa: E402
from plan import FLOWS, FORKS, NODES  # noqa: E402

Arp = namedtuple("Arp", "t outgoing operation sender target")
COMPLETE = os.environ.get("PARALLAX_GROUP_RUN")


class Plan(unittest.TestCase):
    def test_the_connections_cover_what_the_experiment_claims(self):
        pairs = {(f.client, f.server) for f in FLOWS}
        self.assertEqual({frozenset(p) for p in pairs}, {frozenset(p) for p in ("ab", "ac", "bc")})
        self.assertTrue(any(p[::-1] in pairs for p in pairs))
        self.assertGreater(len(FLOWS), len(pairs))
        shared = [f for f in FLOWS if f.port]
        self.assertEqual(len({f.port for f in shared}), 1)
        self.assertEqual(len({f.server for f in shared}), 2)
        self.assertEqual(len(set(FORKS.values())), 3)

    def test_the_kernels_table_is_read_as_connections_with_members(self):
        table = ("head\n"
                 "0: 0400400A:2328 0500400A:8E76 01 0:0 0:0 0 0 0 524 1\n"
                 "1: 0400400A:2328 0500400A:8E77 06 0:0 0:0 0 0 0 0 1\n"
                 "2: 0400400A:2328 0900400A:8E78 01 0:0 0:0 0 0 0 525 1\n")
        six = "head\n0: 0000000000000000FFFF00000400400A:0050 0000000000000000FFFF00000500400A:0051 01 0:0 0:0 0 0 0 9 1\n"
        found = plan.established([table, six], "10.64.0.4", {"node-b": "10.64.0.5"})
        self.assertEqual(found, {(9000, "node-b", 36470): 524, (80, "node-b", 81): 9})

    def test_both_ends_must_list_a_connection(self):
        flow = lambda local, peer, remote: {"local_port": local, "peer": peer, "peer_port": remote, "inode": 1}
        one = {"flows": [flow(1, "node-b", 2)]}
        self.assertEqual(plan.unmirrored({"node-a": one, "node-b": {"flows": [flow(2, "node-a", 1)]}}), [])
        self.assertEqual(plan.unmirrored({"node-a": one, "node-b": {"flows": []}}), [("node-a", 1, "node-b", 2)])

    def test_resources_count_running_machines_and_all_six_guests(self):
        machine = lambda phase: {"phase": phase, "shape": {"cpus": 2, "memory": 2 * plan.GIB}}
        self.assertEqual(plan.peak([machine("running")] * 2), plan.PEAK)
        self.assertEqual(plan.peak([machine("stopped")])["guests"], 6)

    def test_only_what_the_run_made_is_ever_removed(self):
        item = lambda i, name, *tags: {"id": i, "name": name, "tags": list(tags)}
        now = [item("old", "p2b-1-x", "p2b-1"), item("mine", "p2b-1-x", "p2b-1"), item("untagged", "p2b-1-x"),
               item("other", "thing", "p2b-1"), item("foreign", "p2b-2-x", "p2b-2")]
        self.assertEqual(plan.leftovers({"old"}, now, "p2b-1"), ["mine"])

    def test_arp(self):
        gateway, new, old = "10.64.0.1", "10.70.32.11", "10.64.0.4"
        ask = lambda t, sender, target=gateway: Arp(t, True, 1, sender, target)
        reply = Arp(3, False, 2, gateway, new)
        verdict = lambda *seen, known=True: plan.arp_verdict(seen, gateway, 1, new, known)[0]
        self.assertEqual(verdict(ask(2, new), reply), "PASS")
        self.assertEqual(verdict(ask(0, old, old), ask(0, old), ask(2, new), reply), "PASS")
        self.assertEqual(verdict(ask(2, old), ask(2, new), reply), "FAIL")
        self.assertEqual(verdict(ask(2, new)), "INCONCLUSIVE")
        self.assertEqual(verdict(ask(2, new), reply, known=False), "INCONCLUSIVE")
        self.assertEqual(verdict(reply), "INCONCLUSIVE")

    def test_a_failed_control_is_not_a_failure_of_the_agent(self):
        check = lambda result, control=False: {"result": result, "control": control}
        self.assertEqual(plan.overall([check("PASS"), check("PASS", True)]), "PASS")
        self.assertEqual(plan.overall([check("FAIL"), check("INCONCLUSIVE")]), "FAIL")
        self.assertEqual(plan.overall([check("FAIL"), check("INCONCLUSIVE", True)]), "INCONCLUSIVE")
        self.assertEqual(plan.overall([check("PASS"), check("INCONCLUSIVE")]), "INCONCLUSIVE")
        self.assertEqual(plan.overall([]), "INCONCLUSIVE")


class Commands(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.run_ = live_group.Run(self.dir.name, 100)

    def test_nothing_is_started_after_the_deadline(self):
        self.run_.deadline = -1
        with mock.patch("subprocess.run") as run, self.assertRaises(live_group.Stop):
            self.run_.vx("machine", "list")
        run.assert_not_called()

    def test_a_made_resource_is_recorded_and_its_own_command_comes_last(self):
        with mock.patch.object(self.run_, "vx", return_value=b'{"id": "mch_1"}') as vx:
            self.run_.make("original-a", "machine", "create", "dsk_1", "--wait", command=("sleep", "infinity"))
        self.assertEqual(vx.call_args.args[-3:], ("--", "sleep", "infinity"))
        saved = json.loads((Path(self.dir.name) / "state.json").read_text())
        self.assertEqual((saved["made"], saved["original-a"]), ([["machine", "mch_1"]], "mch_1"))

    def test_a_signal_stops_new_work_but_not_the_originals_resumption(self):
        self.run_.interrupted = "signal 15"
        self.run_.deadline = -1
        with mock.patch("subprocess.run") as run:
            run.return_value = mock.Mock(returncode=0, stdout=b"{}", stderr=b"")
            with self.assertRaises(live_group.Stop):
                self.run_.vx("machine", "capture", "mch_a")
            run.assert_not_called()
            self.run_.vx("machine", "resume", "mch_a", always=True)
        run.assert_called_once()

    def test_no_original_is_resumed_while_a_capture_is_under_way(self):
        self.run_.save(**{f"original-{n}": f"mch_{n}" for n in NODES})
        busy, seen = set(), []

        def vx(*words, always=False, **_):
            if self.run_.interrupted and not always:
                raise live_group.Stop(self.run_.interrupted)
            if words[1] == "capture":
                busy.add(words[2])
                os.kill(os.getpid(), signal.SIGTERM)
                time.sleep(0.2)
                busy.discard(words[2])
            if words[1] == "resume":
                seen.append(set(busy))
            return b'{"id": "pnt_1"}'
        before = signal.signal(signal.SIGTERM, lambda *_: setattr(self.run_, "interrupted", "signal"))
        try:
            with mock.patch.object(self.run_, "vx", side_effect=vx), contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaises(live_group.Stop):
                    live_group.capture(self.run_)
        finally:
            signal.signal(signal.SIGTERM, before)
        self.assertEqual(seen, [set()] * 3)

    def test_every_source_is_resumed_when_a_capture_fails(self):
        self.run_.save(**{f"original-{n}": f"mch_{n}" for n in NODES})
        said = []

        def vx(*words, **_):
            said.append(words[1:3])
            if words[1:3] == ("capture", "mch_b"):
                raise live_group.Stop("refused")
            return b'{"id": "pnt_1"}'
        with mock.patch.object(self.run_, "vx", side_effect=vx), contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(live_group.Stop):
                live_group.capture(self.run_)
        self.assertLessEqual({("resume", f"mch_{n}") for n in NODES}, set(said))


class Launch(unittest.TestCase):
    """The live run of 2026-12-24 recorded two agents before they were running, and lost their
    attachments with that. The delay is made certain here."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = Path(self.dir.name)
        self.agent = Path(shutil.which("sleep")).resolve()

    def launched(self, delay, seconds=10):
        """guest.launch() with an agent that stays a shell for `delay` before it is the agent."""
        real, limited = subprocess.Popen, guest.confirmed
        late = lambda words, **options: real(
            ["sh", "-c", f'sleep {delay}; exec "$0" 1.5', words[0]], **options)
        with mock.patch.object(guest.subprocess, "Popen", late), \
                mock.patch.object(guest, "confirmed", lambda pid, argv: limited(pid, [str(self.agent), "1.5"], seconds)):
            thread = threading.Thread(target=guest.launch, args=(self.root, self.agent))
            thread.start()
            path = self.root / "agent-process.json"
            while not path.exists():
                time.sleep(0.01)
            record = json.loads(path.read_text())
            with mock.patch.object(guest, "attachments", lambda pid: {"seen": pid}):
                report = guest.inspect(self.root)
            thread.join()
        return record, report

    def test_a_late_agent_is_recorded_as_itself(self):
        record, report = self.launched(0.6)
        self.assertTrue(record["confirmed"] and record["waited"] >= 0.5, record)
        self.assertEqual((record["exe"], report["identity"]), (str(self.agent), True))

    def test_without_confirmation_the_other_evidence_is_kept(self):
        record, report = self.launched(1.2, seconds=0.2)
        self.assertFalse(record["confirmed"] or report["identity"])
        self.assertIn("never ran", record["error"])
        self.assertEqual(report["attachments"], {"value": {"seen": record["pid"]}})
        self.assertEqual(json.loads((self.root / "agent-exit.json").read_text()), {"returncode": 0})

    def test_the_program_alone_is_not_yet_the_agent(self):
        """Between the kernel's change of program and of arguments, a reading has one without the other."""
        argv = [str(self.agent), "group", "/g"]
        shell = {"pid": 7, "started": 1, "state": "R", "exe": "/usr/bin/python3", "argv": ["python3", "guest.py"]}
        half, whole = {**shell, "exe": str(self.agent), "argv": [""]}, {**shell, "exe": str(self.agent), "argv": argv}
        readings = iter([shell, half, whole, whole])
        with mock.patch.object(guest, "process", lambda pid: next(readings)):
            record = guest.confirmed(7, argv)
        self.assertEqual((record["confirmed"], record["argv"], list(readings)), (True, argv, []))

    def test_readiness_is_bounded_and_needs_both_directions(self):
        one = [{"link_id": 1, "prog_id": 1}]
        for links, code in (({"ingress": one, "egress": one}, 0), ({"ingress": one, "egress": []}, 1)):
            report = {"identity": True, "attachments": {"value": links}}
            with mock.patch.object(guest, "inspect", return_value=report), contextlib.redirect_stdout(io.StringIO()) as said:
                self.assertEqual(guest.ready(self.root, 0.3), code)
            self.assertEqual(json.loads(said.getvalue()), report)


@unittest.skipUnless(COMPLETE, "needs PARALLAX_GROUP_RUN")
class Tampering(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = Path(self.dir.name) / "run"
        shutil.copytree(COMPLETE, self.root)

    def judged(self):
        with contextlib.redirect_stdout(io.StringIO()):
            verdict = live_group.judge(self.root)
        checks = json.loads((self.root / "verdict.json").read_text())["checks"]
        return verdict, {c["check"]: c["result"] for group in checks.values() for c in group if c["result"] != "PASS"}

    def edit(self, name, change):
        path = self.root / name
        path.write_text(change(path.read_text()))

    def edit_json(self, name, change):
        value = json.loads((self.root / name).read_text())
        change(value)
        (self.root / name).write_text(json.dumps(value))

    def expect(self, section, result, *fragments):
        verdict, bad = self.judged()
        self.assertEqual(verdict[section], result, bad)
        for fragment in fragments:
            self.assertTrue(any(fragment in name for name in bad), (fragment, bad))

    def every(self, flow, change, branch="fork"):
        for when in ("after", "final"):
            self.edit(f"raw/{branch}/{when}/{flow}-client.jsonl", change)

    def test_untouched(self):
        verdict, bad = self.judged()
        self.assertEqual((set(verdict.values()), bad), ({"PASS"}, {}))

    def test_missing_message(self):
        drop = lambda text: "".join(line for line in text.splitlines(True) if '"seq":60,' not in line)
        self.every("ac1", drop)
        self.expect("MAIN", "FAIL", "ac1: one socket")

    def test_replaced_socket(self):
        def swap(text):
            lines = text.splitlines(True)
            return "".join(lines[:-3] + [re.sub(r'"cookie":\d+', '"cookie":999', line) for line in lines[-3:]])
        self.every("cb1", swap)
        self.expect("MAIN", "FAIL", "cb1: one socket")

    def test_challenge_of_the_other_branch(self):
        nonces = json.loads((self.root / "challenges.json").read_text())
        self.every("ab2", lambda text: text.replace(nonces["fork"]["ab2"], nonces["original"]["ab2"]))
        self.expect("MAIN", "FAIL", "ab2: one socket")

    def test_disturbed_original_is_inconclusive(self):
        drop = lambda text: "".join(line for line in text.splitlines(True) if '"seq":60,' not in line)
        self.every("bc1", drop, "original")
        self.expect("MAIN", "INCONCLUSIVE", "bc1: original pair")

    def rewrite(self, name, client_port, change):
        """Change the last packet with data from `client_port` in a capture."""
        path = self.root / name
        data, at, last = bytearray(path.read_bytes()), 24, None
        while at + 16 <= len(data):
            size = struct.unpack_from("<I", data, at + 8)[0]
            ip = at + 16 + 20
            if size > 100 and struct.unpack_from(">H", data, ip + 20)[0] == client_port and data[ip + 12:ip + 14] == bytes([10, 70]):
                last = ip
            at += 16 + size
        change(data, last)
        path.write_bytes(data)

    def test_reset_on_the_wire(self):
        self.rewrite("raw/fork/after/a-wire.pcap", 40001, lambda d, ip: d.__setitem__(ip + 33, 4))
        self.expect("MAIN", "FAIL", "bytes continue on the wire")

    def test_untranslated_packet(self):
        old = json.loads((self.root / "state.json").read_text())["address-a"]
        change = lambda d, ip: d.__setitem__(slice(ip + 12, ip + 16), bytes(map(int, old.split("."))))
        for when in ("after", "final"):
            self.rewrite(f"raw/fork/{when}/a-wire.pcap", 40001, change)
        self.expect("MAIN", "FAIL", "no packet of a fork carries an original's address")

    def test_unexpected_accept(self):
        extra = '{"event":"accept","t":1,"connection":"x","sock":{}}\n'
        for when in ("after", "final"):
            self.edit(f"raw/fork/{when}/b-server.jsonl", lambda text: text + extra)
        self.expect("MAIN", "FAIL", "accepted nothing else")

    def test_undiscovered_connection(self):
        self.edit_json("inspect/armed/original-a.json", lambda r: r["status"]["value"]["flows"].pop())
        self.expect("MAIN", "FAIL", "discovery on a", "both ends")

    def test_idle_connection_and_classifier_faults(self):
        for name, change in {"translated both ways": lambda s: s["flows"][0].update(rx=0),
                             "no fault": lambda s: s["counters"].update(errors=1),
                             "nothing fresh yet": lambda s: s["counters"].update(fresh=1)}.items():
            with self.subTest(name):
                path = self.root / "inspect/inherited/fork-c.json"
                before = path.read_text()
                self.edit_json("inspect/inherited/fork-c.json", lambda r: change(r["status"]["value"]))
                self.expect("MAIN", "FAIL", "fork c: every connection translated")
                path.write_text(before)

    def test_restarted_agent(self):
        self.edit_json("inspect/inherited/fork-b.json", lambda r: r.update(identity=False))
        self.expect("MAIN", "FAIL", "fork b: same agent process")

    def test_identity_and_attachments_are_judged_apart(self):
        def reattached(report):
            report["attachments"]["value"]["egress"][0]["link_id"] += 1
        self.edit_json("inspect/inherited/fork-c.json", reattached)
        _, bad = self.judged()
        self.assertEqual(bad, {"fork c: same ingress and egress attachments": "FAIL"})
        self.edit_json("inspect/inherited/fork-c.json", lambda r: r.update(attachments={"error": "lost"}))
        self.assertEqual(self.judged()[1], {"fork c: same ingress and egress attachments": "INCONCLUSIVE"})

    def test_late_recovery(self):
        def later(report):
            log = report["log"]["value"].splitlines()
            rows = [json.loads(line) if line.startswith("{") else line for line in log]
            for row in rows:
                if isinstance(row, dict) and row["event"] == "active":
                    row["t"] -= 46
            report["log"]["value"] = "\n".join(r if isinstance(r, str) else json.dumps(r) for r in rows) + "\n"
        self.edit_json("inspect/restored/fork-a.json", later)
        # Messages from before the capture now lie after "active", and must not count.
        self.expect("MAIN", "FAIL", "ab1: first message within 45 s")

    def test_late_by_the_runners_clock(self):
        self.edit_json("state.json", lambda s: s["times"].update(observed=s["times"]["forks-running"] + 46))
        self.expect("MAIN", "FAIL", "by the runner's clock")

    def test_missing_evidence_is_never_a_pass(self):
        for name in ("raw/fork/after/b-wire.pcap", "raw/fork/final/c-server.jsonl", "inspect/fresh/fork-a.json",
                     "probes/ab1.jsonl", "raw/original/after/a-arp.pcap", "challenges.json"):
            with self.subTest(name):
                saved = (self.root / name).read_bytes()
                (self.root / name).unlink()
                self.assertIn(self.judged()[0]["MAIN"], ("INCONCLUSIVE", "FAIL"))
                (self.root / name).write_bytes(saved)

    def test_other_sections(self):
        cases = (("COLLISION", "collision.json", lambda r: r["attempt"].update(connected=True)),
                 ("COLLISION", "inspect/collision/fork-a.json", lambda r: r["status"]["value"]["counters"].update(collisions=0)),
                 ("ISOLATION", "isolation.json", lambda r: r["attempts"][0].update(connected=True)),
                 ("ISOLATION", "inspect/isolation/fork-c.json", lambda r: r["status"]["value"]["counters"].update(unplanned=0)),
                 ("CLEAN-UP", "clean-up.json", lambda r: r.update(clean=False)),
                 ("CLEAN-UP", "state.json", lambda r: r.update(elapsed=901)))
        for section, name, change in cases:
            with self.subTest(name):
                saved = (self.root / name).read_bytes()
                self.edit_json(name, change)
                self.expect(section, "FAIL")
                (self.root / name).write_bytes(saved)

    def test_pending_connection_that_lost_its_data(self):
        self.edit("pending/fork-server.jsonl", lambda text: "".join(
            line for line in text.splitlines(True) if "queued 3" not in line))
        self.expect("PENDING-ACCEPT", "FAIL", "fork: accepted late")


if __name__ == "__main__":
    unittest.main()
