import ipaddress
import struct
import unittest

from check_agent import check, health


class AgentEvidence(unittest.TestCase):
    def test_requires_live_translation_in_both_directions(self):
        armed = dict(event="armed", inode=123)
        active = dict(event="translated", inode=123, address="10.70.2.11")
        stats = dict(event="stats", rx=3, tx=4, errors=0, collisions=0)
        self.assertEqual(check([armed, active, stats], active["address"]), stats)
        for bad in ([armed, stats], [armed, active, dict(stats, rx=0)],
                    [armed, active, dict(stats, collisions=1)], [armed, active, dict(stats, errors=1)],
                    [armed, dict(active, inode=124), stats], [armed, active, stats, dict(event="failed")]):
            with self.assertRaises(ValueError):
                check(bad, active["address"])


class AgentHealth(unittest.TestCase):
    def setUp(self):
        self.plan = dict(self_old="10.64.0.4", peer_old="10.64.0.5", self_new="10.70.2.11",
                         peer_new="10.70.2.12", self_port=40001, peer_port=9000)
        plan_key = b"".join(ipaddress.IPv4Address(self.plan[k]).packed for k in
                            ("self_old", "peer_old", "self_new", "peer_new"))
        plan_key += struct.pack("!HH", self.plan["self_port"], self.plan["peer_port"])
        self.report = {
            "launch": {"value": {"pid": 23}}, "exit": {"value": None},
            "process": {"value": {"pid": 23}}, "identity": True,
            "log": {"value": '{"event":"armed","inode":123}\n'
                             '{"event":"translated","inode":123,"address":"10.70.2.11"}\n'},
            "verifier_and_errors": {"value": ""},
            "kernel": {"value": {
                "program_ids": [1, 2],
                "attachments": {"ingress": [{"prog_id": 1}], "egress": [{"prog_id": 2}]},
                "maps": {"plan": {"value": [plan_key.hex()]}, "stats": {"value": [3, 4, 2, 0, 0]},
                         "mode": {"value": [1]}}}},
            "addresses": {"value": {"rc": 0, "stdout": """[
                {"ifname":"eth0","addr_info":[{"local":"10.70.2.11","prefixlen":32}]},
                {"ifname":"lo","addr_info":[{"local":"10.64.0.4","prefixlen":32}]}]"""}},
            "arp_announce": {"value": {"all": 0, "eth0": 2, "effective": 2}},
            "default_route": {"value": {"rc": 0, "stdout": '[{"dst":"default","gateway":"10.64.0.1"}]'}},
            "neighbours": {"value": {"rc": 0, "stdout":
                '[{"dst":"10.64.0.1","lladdr":"02:00:0a:40:00:01","state":["REACHABLE"]}]'}},
        }

    def assess(self):
        return health(self.report, self.plan, "final", self.report)

    def test_active_agent_passes_independent_checks(self):
        self.assertTrue(all(row["ok"] for row in self.assess().values()))

    def test_failed_lookup_does_not_erase_agent_exit_or_activation(self):
        self.report.update(process={"error": "no such process"}, identity=False, exit={"value": {"returncode": -9}})
        state = self.assess()
        self.assertFalse(state["process_exists"]["ok"])
        self.assertFalse(state["process_identity"]["ok"])
        self.assertEqual(state["exit"]["observed"], {"value": {"returncode": -9}})
        self.assertTrue(state["activation"]["ok"])

    def test_activation_error_while_process_is_alive_and_gated(self):
        self.report["log"]["value"] = '{"event":"armed","inode":123}\n'
        self.report["verifier_and_errors"]["value"] = '{"event":"failed","reason":"activation failed","gated":true}\n'
        self.report["kernel"]["value"]["maps"]["mode"]["value"] = [0]
        state = self.assess()
        self.assertTrue(state["process_identity"]["ok"])
        self.assertFalse(state["activation"]["ok"])
        self.assertFalse(state["agent_failure"]["ok"])
        self.assertEqual(state["gate_mode"]["observed"], [0])

    def test_missing_egress_attachment_with_loaded_programs(self):
        self.report["kernel"]["value"]["attachments"]["egress"] = []
        state = self.assess()
        self.assertTrue(state["programs"]["ok"])
        self.assertTrue(state["ingress"]["ok"])
        self.assertFalse(state["egress"]["ok"])

    def test_arp_source_setting_must_take_effect(self):
        for bad in ({"value": {"all": 0, "eth0": 0, "effective": 0}},
                    {"value": {"all": 3, "eth0": 2, "effective": 3}}, {"error": "read-only"}):
            self.report["arp_announce"] = bad
            self.assertFalse(self.assess()["arp_announce"]["ok"])

    def test_unresolved_gateway_is_reported_without_blaming_the_classifier(self):
        for stdout in ("", '[{"dst":"10.64.0.1","state":["FAILED"]}]'):
            self.report["neighbours"]["value"]["stdout"] = stdout
            state = self.assess()
            self.assertFalse(state["gateway_neighbour"]["ok"])
            self.assertTrue(state["classifier_errors"]["ok"])

    def test_effective_announce_is_the_larger_value(self):
        from pathlib import Path
        import tempfile
        from agent_probe import announce
        with tempfile.TemporaryDirectory() as temp:
            for name, number in (("all", "1"), ("eth0", "2")):
                (Path(temp) / name).mkdir()
                (Path(temp) / name / "arp_announce").write_text(number + "\n")
            self.assertEqual(announce(Path(temp)), {"all": 1, "eth0": 2, "effective": 2})

    def test_inherited_traffic_is_recorded_before_the_fresh_connection(self):
        from pathlib import Path
        runner = Path(__file__).with_name("live-final.sh").read_text()
        order = [runner.index(text) for text in (
            'until_guest "$FA" 45 "$goal"', 'collect fork after', 'collect_agent_pair inherited',
            'tcp_proof.py client node-b', 'collect_agent_pair final', 'collect_arp "$FA"')]
        self.assertEqual(order, sorted(order))

    def test_comm_lookup_can_miss_same_executable_and_launch(self):
        import subprocess
        import sys
        from agent_probe import process, same_process
        script = ("import ctypes,time; ctypes.CDLL(None).prctl(15,b'prlx-regress',0,0,0); "
                  "print('ready',flush=True); time.sleep(10)")
        with subprocess.Popen([sys.executable, "-c", script], stdout=subprocess.PIPE, text=True) as child:
            try:
                self.assertEqual(child.stdout.readline().strip(), "ready")
                recorded = process(child.pid)
                old = subprocess.run(["pgrep", "-x", "parallax-agent"], capture_output=True, text=True)
                self.assertNotIn(str(child.pid), old.stdout.splitlines())
                self.assertIn("-c", recorded["argv"])
                self.assertTrue(same_process(recorded, process(child.pid)))
            finally:
                child.terminate()

    def test_runner_avoids_exact_pgrep(self):
        # BusyBox pgrep -x compares argv[0], so it misses an agent started by its full path.
        from pathlib import Path
        for script in Path(__file__).parent.glob("*.sh"):
            self.assertNotRegex(script.read_text(), r"pgrep\s+-\w*x", script.name)

    def test_only_attached_tcx_links_count(self):
        from agent_probe import kernel_state
        from pathlib import Path
        import tempfile
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp) / "23" / "fdinfo"
            directory.mkdir(parents=True)
            (directory / "4").write_text("prog_id:\t1\n")
            (directory / "5").write_text("link_type:\ttcx\nlink_id:\t2\nprog_id:\t1\n"
                                         "ifindex:\t8\nattach_type:\t46 (ingress)\n")
            (directory / "6").write_text("link_type:\ttcx\nlink_id:\t3\nprog_id:\t1\n"
                                         "ifindex:\t0\nattach_type:\t47 (egress)\n")
            state = kernel_state(23, 8, Path(temp))
        self.assertEqual(state["program_ids"], [1])
        self.assertEqual(state["attachments"]["ingress"][0]["link_id"], 2)
        self.assertEqual(state["attachments"]["egress"], [])

    def test_evidence_from_both_forks_precedes_removal_even_on_exec_failure(self):
        import subprocess
        from pathlib import Path
        import tempfile
        helper = Path(__file__).with_name("agent-diagnostics.sh")
        script = """
          set -euo pipefail
          source "$1"
          R=$2 CODE=/opt/parallax D=/opt/parallax/ordinary-2 FA=fork-a FB=fork-b
          touch "$R/ebpf"
          vx() { echo "exec-$3" >> "$R/order"; return 1; }
          fetch() { echo "$1-$2" >> "$R/order"; return 1; }
          remove_forks() { echo removed >> "$R/order"; }
          diagnose_and_remove_forks
        """
        with tempfile.TemporaryDirectory() as temp:
            subprocess.run(["bash", "-c", script, "test", helper, temp], check=True)
            output = Path(temp)
            order = (output / "order").read_text().splitlines()
            self.assertEqual(order[-1], "removed")
            for role, fork in (("client", "fork-a"), ("server", "fork-b")):
                self.assertIn("exec-" + fork, order)
                self.assertIn(fork + "-translate.log", order)
                self.assertIn(fork + "-wire.pcap", order)
                self.assertIn("inspection exec failed", (
                    output / "diagnostics" / "before-removal" / role / "unavailable.txt").read_text())

    def test_source_recovery_attempts_both_guests_after_resume_error(self):
        import subprocess
        from pathlib import Path
        import tempfile
        helper = Path(__file__).with_name("agent-diagnostics.sh")
        script = """
          set -euo pipefail
          source "$1"
          R=$2 D=/opt/parallax/ordinary-2 A=source-a B=source-b
          touch "$R/ebpf"
          vx() {
            if [ "$2" = get ]; then echo paused; return; fi
            echo "resume-$3" >> "$R/order"
            [ "$3" = source-b ]
          }
          field() { cat; }
          guest() { echo "release-$1" >> "$R/order"; }
          recover_originals
        """
        with tempfile.TemporaryDirectory() as temp:
            result = subprocess.run(["bash", "-c", script, "test", helper, temp])
            self.assertEqual(result.returncode, 1)
            self.assertEqual((Path(temp) / "order").read_text().splitlines(),
                             ["resume-source-a", "release-source-a", "resume-source-b", "release-source-b"])

    def test_supervisor_preserves_separate_logs_and_child_exit(self):
        import json
        from pathlib import Path
        import tempfile
        from agent_probe import launch
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            binary = directory / "agent"
            binary.write_text("#!/bin/sh\necho activated\necho diagnostic >&2\nexit 7\n")
            binary.chmod(0o700)
            launch(directory, binary)
            self.assertEqual(json.loads((directory / "agent-exit.json").read_text()), {"returncode": 7})
            self.assertEqual((directory / "translate.log").read_text(), "activated\n")
            self.assertEqual((directory / "agent.stderr").read_text(), "diagnostic\n")
