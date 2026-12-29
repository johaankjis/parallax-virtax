"""Local tests for the M1 fixture: python3 -m unittest discover -s tests/tcp -v

Real sockets over loopback, except the fork tests: nothing here can fork a machine, so they
rewrite a real run's logs into the shape a fork would leave. They test the verifier, not virtax.
"""
import contextlib
import io
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import tcp_proof as proof

FIXTURE = str(Path(proof.__file__))
NONCES = {"original": {"client": "a" * 32, "server": "b" * 32},
          "fork": {"client": "c" * 32, "server": "d" * 32}}


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def wait_until(check, what, seconds=10):
    end = time.monotonic() + seconds
    while not check():
        if time.monotonic() > end:
            raise AssertionError(f"timed out waiting for {what}")
        time.sleep(0.01)


class Relay:
    """A TCP relay whose live connections can be cut while it goes on listening."""

    def __init__(self, target):
        self.target, self.live = target, []
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.port = self.listener.getsockname()[1]
        self.serving = threading.Thread(target=self.serve, daemon=True)
        self.serving.start()

    def serve(self):
        with contextlib.suppress(OSError):
            while True:
                near, _ = self.listener.accept()
                far = socket.create_connection(("127.0.0.1", self.target))
                self.live += [near, far]
                for pair in ((near, far), (far, near)):
                    threading.Thread(target=self.pump, args=pair, daemon=True).start()

    def pump(self, source, sink):
        with contextlib.suppress(OSError):
            while data := source.recv(4096):
                sink.sendall(data)
        self.shut(source, sink)

    @staticmethod
    def shut(*sockets):
        for each in sockets:
            with contextlib.suppress(OSError):
                each.shutdown(socket.SHUT_RDWR)

    def cut(self):
        self.shut(*self.live)

    def stop(self):
        self.shut(self.listener)
        self.cut()
        self.serving.join()
        for each in (self.listener, *self.live):
            each.close()


# Endpoints that behave as the brief forbids: on a lost connection they quietly open another and
# carry on the same session, connection ID and counter, never logging a second connect or accept.
# Their socket evidence is honest, as the kernel is the witness being tested.
IMPOSTORS = """
import os, socket, sys, time
sys.path.insert(0, sys.argv[1])
import tcp_proof as p
from pathlib import Path
role, port, control = sys.argv[2], int(sys.argv[3]), Path(sys.argv[4])
ID, SESSION = "1" * 32, "2" * 32
seq = 0
def client():
    global seq
    opened = False
    while True:
        try:
            with socket.create_connection(("127.0.0.1", port)) as s, s.makefile("rb") as r:
                w = p.Witness(s, "lo")
                if not opened:
                    p.emit("connect", session=SESSION, sock=w.look()); opened = True
                while True:
                    mine = p.challenge(control)
                    s.sendall(p.encode(p.request_message(SESSION, seq + 1, mine)))
                    ack = p.receive(r, w); seq += 1
                    p.emit("ack", **ack, sock=w.look()); time.sleep(.01)
        except (OSError, RuntimeError):
            time.sleep(.05)
def server():
    global seq
    listener = socket.create_server(("127.0.0.1", port))
    p.emit("listen"); opened = False
    while True:
        s, _ = listener.accept()
        try:
            with s, s.makefile("rb") as r:
                w = p.Witness(s, "lo")
                if not opened:
                    p.emit("accept", connection=ID, sock=w.look()); opened = True
                while True:
                    q = p.receive(r, w); resent = q["seq"] == seq; seq = q["seq"]
                    ack = p.ack_message(ID, q["session"], seq, q["client_challenge"], p.challenge(control))
                    if not resent:  # a message cut off in flight is answered again, unlogged
                        p.emit("receive", **ack, sock=w.look())
                    s.sendall(p.encode(ack))
        except (OSError, RuntimeError):
            pass
globals()[role]()
"""


class Case(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="parallax-tcp-"))
        self.addCleanup(shutil.rmtree, self.dir)
        for role in proof.ROLES:
            (self.dir / f"control-{role}").mkdir()
        self.port = free_port()

    def spawn(self, command, log):
        with open(self.dir / log, "w") as out:
            process = subprocess.Popen([sys.executable, *command], stdout=out)
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        return process

    def start(self, relay=False, impostor=False):
        def command(role, port):
            control = str(self.dir / f"control-{role}")
            if impostor:
                return ["-c", IMPOSTORS, str(Path(FIXTURE).parent), role, str(port), control]
            where = ["127.0.0.1"] if role == "client" else ["--bind", "127.0.0.1"]
            pace = ["--interval", "0.01"] if role == "client" else []
            return [FIXTURE, role, *where, *pace, "--port", str(port), "--iface", "lo",
                    "--control", control]
        self.server = self.spawn(command("server", self.port), "server.live")
        wait_until(lambda: self.events("server", "listen"), "server")
        port = self.port
        if relay:
            self.relay = Relay(self.port)
            self.addCleanup(self.relay.stop)
            port = self.relay.port
        self.client = self.spawn(command("client", port), "client.live")
        self.progress()

    def events(self, role, event):
        rows = map(json.loads, proof.lines_of(self.dir / f"{role}.live"))
        return [row for row in rows if row["event"] == event]

    def progress(self, more=25):
        goal = len(self.events("client", "ack")) + more
        wait_until(lambda: len(self.events("client", "ack")) >= goal, f"{more} more ACKs")

    def observe(self, when):
        for role in proof.ROLES:  # client first: the server's log then covers it
            shutil.copy(self.dir / f"{role}.live", self.dir / f"{role}-{when}.jsonl")

    def challenge(self, nonces=NONCES["original"]):
        for role in proof.ROLES:
            (self.dir / f"control-{role}" / "challenge").write_text(nonces[role])

    def check(self):
        return proof.check_branch(self.dir, NONCES["original"], 20)


class OnePair(Case):
    def test_continuous_connection_passes_across_hold_and_freeze(self):
        self.start()
        hold = self.dir / "control-client" / "hold"
        hold.touch()
        wait_until(lambda: self.events("client", "hold"), "barrier")
        for process in (self.client, self.server):  # stands in for pausing both machines
            process.send_signal(signal.SIGSTOP)
        self.observe("before")
        time.sleep(0.5)
        self.observe("frozen")
        self.assertEqual((self.dir / "client-before.jsonl").read_bytes(),
                         (self.dir / "client-frozen.jsonl").read_bytes())
        for process in (self.server, self.client):
            process.send_signal(signal.SIGCONT)
        self.challenge()
        hold.unlink()
        self.progress()
        self.observe("after")
        self.assertGreater(self.check()["gap"], 0.5)
        self.assertEqual(self.command_line(), 0)

    def command_line(self):
        return subprocess.run([sys.executable, FIXTURE, "verify-branch", "--dir", str(self.dir),
                               "--client-challenge", "a" * 32, "--server-challenge", "b" * 32],
                              capture_output=True).returncode

    def test_continuous_connection_passes_when_frozen_mid_stream(self):
        self.start()
        for process in (self.client, self.server):
            process.send_signal(signal.SIGSTOP)
        self.observe("before")
        time.sleep(0.3)
        for process in (self.server, self.client):
            process.send_signal(signal.SIGCONT)
        self.challenge()
        self.progress()
        self.observe("after")
        self.check()

    def test_forced_disconnect_ends_the_client_and_is_rejected(self):
        self.start(relay=True)
        self.observe("before")
        self.challenge()
        self.progress()
        self.relay.cut()
        self.assertEqual(self.client.wait(10), 1)
        self.observe("after")
        with self.assertRaisesRegex(proof.Rejected, "unexpected event fatal"):
            self.check()
        self.assertEqual(self.command_line(), 1)

    def test_hidden_reconnect_with_continuous_counters_is_rejected(self):
        self.start(relay=True, impostor=True)
        self.observe("before")
        self.relay.cut()
        self.progress()
        self.challenge()
        self.progress()
        self.observe("after")
        # Everything an application-level check can see is perfect...
        acks = self.events("client", "ack")
        self.assertEqual([row["seq"] for row in acks], list(range(1, len(acks) + 1)))
        self.assertEqual(len({(row["session"], row["connection"]) for row in acks}), 1)
        self.assertEqual(len(self.events("client", "connect")), 1)
        self.assertEqual(len(self.events("server", "accept")), 1)
        # ...and the kernel's evidence rejects it, at each end by itself.
        for role, load in (("client", proof.load_client),
                           ("server", lambda path: proof.load_server(path, "1" * 32))):
            # Which symptom comes first depends on where in a message the cut landed.
            with self.assertRaisesRegex(proof.Rejected,
                                        "kernel socket identity changed|not ESTABLISHED"):
                load(self.dir / f"{role}-after.jsonl")
        self.assertEqual(self.command_line(), 1)

    def test_byte_count_alone_exposes_a_reconnect(self):
        """Even were every identity field to collide, a new socket's byte count restarts."""
        self.start(relay=True, impostor=True)
        self.relay.cut()
        self.progress()
        rows = [json.loads(line) for line in proof.lines_of(self.dir / "client.live")]
        for row in rows:
            row["sock"].update(proof.identity(rows[0]["sock"]), state=proof.ESTABLISHED)
        path = self.dir / "collided.jsonl"
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))
        with self.assertRaisesRegex(proof.Rejected, "kernel received"):
            proof.load_client(path)

    def test_proxy_between_the_ends_is_rejected(self):
        self.start(relay=True)
        self.observe("before")
        self.challenge()
        self.progress()
        self.observe("after")
        with self.assertRaisesRegex(proof.Rejected, "not one TCP connection"):
            self.check()

    def test_missing_challenge_is_rejected(self):
        self.start()
        self.observe("before")
        self.progress()
        self.observe("after")
        with self.assertRaisesRegex(proof.Rejected, "fresh challenges"):
            self.check()


class ForkVerifier(Case):
    """A real run, recast as the logs of an original pair and a fork pair."""

    ADDRESS = {"original": {"client": "10.64.0.11", "server": "10.64.0.12"},
               "fork": {"client": "10.64.0.21", "server": "10.64.0.22"}}

    def setUp(self):
        super().setUp()
        self.start()
        self.observe("before")
        self.challenge()
        self.progress()
        self.observe("after")
        probe = subprocess.run([sys.executable, FIXTURE, "client", "127.0.0.1", "--count", "1",
                                "--iface", "lo", "--port", str(self.port)],
                               capture_output=True, text=True, check=True)
        self.observe("final")
        self.root = self.dir / "evidence"
        for branch in proof.BRANCHES:
            (self.root / branch).mkdir(parents=True)
            for when in ("before", "after", "final"):
                for role in proof.ROLES:
                    self.recast(branch, role, when)
        self.probe_rows = [json.loads(line) for line in probe.stdout.splitlines()]
        fork = self.ADDRESS["fork"]
        for row in self.probe_rows:
            row["sock"]["local"][0], row["sock"]["peer"][0] = fork["client"], fork["server"]
        self.write("fork/probe.jsonl", self.probe_rows)
        (self.root / "challenges.json").write_text(json.dumps(NONCES))

    def write(self, name, rows):
        (self.root / name).write_text("".join(json.dumps(row) + "\n" for row in rows))

    def recast(self, branch, role, when):
        captured = len(proof.lines_of(self.dir / f"{role}-before.jsonl"))
        old = self.ADDRESS["original"]
        peer = "server" if role == "client" else "client"
        main = self.events("client", "ack")[0]["connection"]
        rows = []
        for at, line in enumerate(proof.lines_of(self.dir / f"{role}-{when}.jsonl")):
            row = json.loads(line)
            if branch == "original" and row.get("connection", main) != main:
                continue  # the probe belongs to the fork
            if "sock" in row:
                row["sock"]["local"][0], row["sock"]["peer"][0] = old[role], old[peer]
                row["sock"]["nic"] = self.ADDRESS[branch if at >= captured else "original"][role]
            for name in proof.ROLES:
                if row.get(f"{name}_challenge"):
                    row[f"{name}_challenge"] = NONCES[branch][name]
            if at >= captured and branch == "fork":
                row["t"] += 1
            rows.append(row)
        self.write(f"{branch}/{role}-{when}.jsonl", rows)

    def check_fork(self, stable=False):
        with contextlib.redirect_stdout(io.StringIO()):
            proof.check_fork(self.root, NONCES, 20, stable)

    def edit(self, name, change):
        path = self.root / name
        rows = [json.loads(line) for line in proof.lines_of(path)]
        change(rows)
        self.write(name, rows)

    def test_good_fork_logs_pass(self):
        self.check_fork()

    def test_stable_addresses_pass_only_when_declared(self):
        with self.assertRaisesRegex(proof.Rejected, "not a stable one"):
            self.check_fork(stable=True)
        stable = {"10.64.0.11": "198.18.0.1", "10.64.0.12": "198.18.0.2"}

        def move(rows):
            for row in rows:
                for end in ("local", "peer") if "sock" in row else ():
                    row["sock"][end][0] = stable.get(row["sock"][end][0], row["sock"][end][0])
        for path in self.root.glob("*/*-*.jsonl"):
            self.edit(path.relative_to(self.root), move)
        self.check_fork(stable=True)
        with self.assertRaisesRegex(proof.Rejected, "not at its socket's address"):
            self.check_fork()

    def test_one_branch_presented_as_both_is_rejected(self):
        shutil.rmtree(self.root / "fork")
        shutil.copytree(self.root / "original", self.root / "fork")
        self.write("fork/probe.jsonl", self.probe_rows)
        with self.assertRaisesRegex(proof.Rejected, "challenge of another branch"):
            self.check_fork()

    def test_fork_talking_to_the_original_server_is_rejected(self):
        for when in ("after", "final"):
            shutil.copy(self.root / f"original/server-{when}.jsonl",
                        self.root / f"fork/server-{when}.jsonl")
        with self.assertRaisesRegex(proof.Rejected, "challenge of another branch"):
            self.check_fork()

    def test_fork_still_at_the_original_address_is_rejected(self):
        def move(rows):
            for row in rows:
                if "sock" in row:
                    row["sock"]["nic"] = self.ADDRESS["original"]["client"]
        self.edit("fork/client-before.jsonl", move)
        self.edit("fork/client-after.jsonl", move)
        with self.assertRaisesRegex(proof.Rejected, "original's address"):
            self.check_fork()

    def test_reconnect_accepted_by_the_fork_server_is_rejected(self):
        self.edit("fork/server-after.jsonl", lambda rows: rows.append(
            dict(next(r for r in rows if r["event"] == "accept"), connection="9" * 32)))
        with self.assertRaisesRegex(proof.Rejected, "further connection"):
            self.check_fork()

    def test_probe_that_reached_the_original_is_rejected(self):
        for row in self.probe_rows:
            row["sock"]["peer"][0] = self.ADDRESS["original"]["server"]
        self.write("fork/probe.jsonl", self.probe_rows)
        with self.assertRaisesRegex(proof.Rejected, "not the fork's server"):
            self.check_fork()

    def test_gap_and_repeat_are_rejected(self):
        for change in (lambda rows: rows.pop(-3), lambda rows: rows.insert(-3, rows[-3])):
            with self.subTest():
                self.recast("fork", "client", "after")
                self.edit("fork/client-after.jsonl", change)
                with self.assertRaisesRegex(proof.Rejected, "gap or repeat"):
                    self.check_fork()


if __name__ == "__main__":
    unittest.main()
