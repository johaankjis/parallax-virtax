"""How long may a gate stay closed? Runs in run.sh's VM, on the stand-in of scenario.py.

Every kind of connection is held for 12, 30 and 60 seconds, ended by a release, by the watchdog and by a
fork. Two controls tell the gate from TCP itself: the same outage in the network, without an agent, and
sampled kernel state (timer, retransmissions, aborts) beside what the applications see. The longer
watchdogs are in this test's own configuration only.

--long holds the gate for 300 seconds instead, the longest watchdog the agent accepts. TCP's count of
retransmissions has eight bits and passes 255 on the way.
"""
import json
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

import group_scenario as group
from group_scenario import NEW, OLD, ROOT, arm, check, failures, status
from scenario import CODE, Worker, address, inside_pids, namespace, rows, start, wait

RECOVERY = 45
OPENING = """import socket, sys, time
began = time.monotonic()
try:
    s = socket.create_connection((sys.argv[1], 9000))
    s.sendall(b"x"); assert s.recv(1) == b"x"
    print(f"made after {time.monotonic() - began:.1f} s")
except OSError as error:
    print(f"failed after {time.monotonic() - began:.1f} s: {error!r}")"""
MOVING = ("ab", "ab2", "ac", "ca", "cb")
PLAIN = "--observe" in sys.argv  # report times of death only; for an agent known to fail
LONG = "--long" in sys.argv


class Cable(Worker):
    cut = False

    def handle(self, role, frame):
        if not self.cut:
            super().handle(role, frame)


def output(role, *argv):
    return subprocess.run(["ip", "netns", "exec", role, *argv], text=True, capture_output=True).stdout


def last(role, name):
    found = [r for r in rows(ROOT / role / name)]
    return found[-1] if found else {"event": None}


def dead():
    """Connections whose application was told that they ended: {name: (time, reason)}."""
    found = {}
    for role in ("a", "c"):
        for row in rows(ROOT / role / "client.jsonl"):
            if row["event"] not in ("connect", "echo"):
                found[row["id"]] = (row["t"], row.get("error", row["event"]))
    for name, role in (("bulk", "a"), ("full", "a")):
        for path in (ROOT / role / f"{name}.jsonl", ROOT / "b" / f"{name}-sink.jsonl"):
            for row in rows(path):
                if row["event"] in ("error", "end", "wrong"):
                    found[name] = (row["t"], row.get("error", row["event"]))
    return found


class Sampler(threading.Thread):
    """What TCP is doing, from the kernel, once a second."""

    def __init__(self):
        super().__init__(daemon=True)
        self.began, self.stop, self.rows = time.time(), False, []

    def run(self):
        while not self.stop:
            text = output("a", "ss", "-tinoHO", "state", "established")
            found = {}
            for line in text.splitlines():
                port = re.search(r":(9000|9200|9300|7000)\s", line)
                timer, retrans = re.search(r"timer:\((\w+),([^,]*),(\d+)\)", line), re.search(r"retrans:(\d+/\d+)", line)
                key = f"{line.split()[2].rsplit(':', 1)[1]}>{port.group(1) if port else '?'}"
                found[key] = (timer.group(1, 2, 3) if timer else None, retrans and retrans.group(1),
                              (re.search(r"unacked:(\d+)", line) or [0, "0"])[1])
            self.rows.append((round(time.time() - self.began, 1), found))
            time.sleep(1)

    def kinds(self):
        return sorted({state[0][0] for _, found in self.rows for state in found.values() if state[0]})

    def show(self):
        for t, found in self.rows[:: max(1, len(self.rows) // 5)]:
            print(f"INFO   +{t}s {found}", flush=True)


def arrived(port):
    """Numbers that have reached guest b's kernel, read by the application or not."""
    text = output("b", "ss", "-tinHO", "state", "established", f"( sport = :{port} )")
    return int((re.search(r"bytes_received:(\d+)", text) or [0, 0])[1]) // 8


def aborts():
    text = "".join(output(r, "nstat", "-asz") for r in OLD)
    return {k: sum(int(v) for v in re.findall(rf"^{k}\s+(\d+)", text, re.M))
            for k in ("TcpExtTCPAbortOnTimeout", "TcpExtTCPTimeouts", "TcpRetransSegs")}


def connect(tag):
    """A new set of connections; those of an earlier case are left behind."""
    for role in OLD:
        for pid in inside_pids(role):
            os.kill(pid, 9)
        for path in (ROOT / role).glob("*.jsonl"):
            path.unlink()
    (ROOT / "pause").touch()
    time.sleep(0.5)
    run = lambda role, name, *args: start(role, ROOT / role / name, "python3", *args)
    for role, port in (("a", 7000), ("b", 9000), ("c", 9000)):
        run(role, "server.jsonl", CODE / "traffic.py", "server", port)
    run("b", "bulk-sink.jsonl", CODE / "stream.py", "sink", 9200, ROOT / "never")
    run("b", "full-sink.jsonl", CODE / "stream.py", "sink", 9300, ROOT / "pause")
    logs = [ROOT / r / "server.jsonl" for r in OLD] + [ROOT / "b" / f"{n}-sink.jsonl" for n in ("bulk", "full")]
    check(f"{tag}: servers listen", wait(30, lambda: all(rows(path) for path in logs)))
    run("a", "client.jsonl", CODE / "traffic.py", "client", ROOT / "a", f"ab={OLD['b']}:9000",
        f"ab2={OLD['b']}:9000", f"ac={OLD['c']}:9000")
    run("c", "client.jsonl", CODE / "traffic.py", "client", ROOT / "c", f"ca={OLD['a']}:7000", f"cb={OLD['b']}:9000")
    run("a", "bulk.jsonl", CODE / "stream.py", "source", OLD["b"], 9200)
    run("a", "full.jsonl", CODE / "stream.py", "source", OLD["b"], 9300)
    good = wait(90, lambda: all(group.latest().get(i, 0) > 10 for i in MOVING) and last("b", "bulk-sink.jsonl").get("seq", 0) > 5000)
    check(f"{tag}: connections started", good, (group.latest(), last("b", "bulk-sink.jsonl")))
    time.sleep(2)  # the paused receiver's window is closed by now


def recovered(tag, opened):
    """Everything moves again within the threshold, on the same sockets, with nothing missing."""
    before, bulk = group.latest(), arrived(9200)
    full = arrived(9300)
    (ROOT / "pause").unlink(missing_ok=True)
    first = {}

    def moved():
        now = dict(group.latest(), bulk=last("b", "bulk-sink.jsonl").get("seq", 0), full=last("b", "full-sink.jsonl").get("seq", 0))
        was = dict(before, bulk=bulk, full=full)
        for name in (*MOVING, "bulk", "full"):
            if now.get(name, 0) > was.get(name, 0):
                first.setdefault(name, round(time.monotonic() - opened, 1))
        return len(first) == len(MOVING) + 2
    good = wait(RECOVERY, moved)
    print(f"INFO {tag}: seconds from opening to first progress {first}", flush=True)
    if PLAIN:
        return
    check(f"{tag}: all connections move again within {RECOVERY} s", good, (first, dead()))
    time.sleep(3)
    check(f"{tag}: no application saw an error", not dead(), dead())
    for role in ("a", "c"):
        for name in MOVING:
            mine = [r for r in rows(ROOT / role / "client.jsonl") if r.get("id") == name]
            if mine:
                numbers = [r["seq"] for r in mine if r["event"] == "echo"]
                check(f"{tag}: {name} has one socket and no gap", len({r["inode"] for r in mine}) == 1
                      and numbers == list(range(1, len(numbers) + 1)), mine[-1])
    for name in ("bulk", "full"):
        got = rows(ROOT / "b" / f"{name}-sink.jsonl")
        check(f"{tag}: {name} has one socket and no gap", len({r["inode"] for r in got if "inode" in r}) == 1
              and got[-1]["event"] == "got", got[-1])


def hold(tag, seconds, start_block, end_block, reopen=False):
    """`reopen`: the paused receiver reads again halfway, so that its window update is lost."""
    connect(tag)
    counted, sampler = aborts(), Sampler()
    began, wall = start_block(), time.time()
    opening = subprocess.Popen(["ip", "netns", "exec", "a", "python3", "-c", OPENING, OLD["c"]], text=True,
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    sampler.start()
    while time.monotonic() - began < seconds:
        time.sleep(0.1)
        if reopen and time.monotonic() - began > seconds / 2:
            (ROOT / "pause").unlink(missing_ok=True)
    ended = dead()
    end_block()
    opened = time.monotonic()
    sampler.stop = True
    now = aborts()
    print(f"INFO {tag}: held {opened - began:.1f} s; timers {sampler.kinds()}; "
          + "; ".join(f"{k} +{now[k] - counted[k]}" for k in counted), flush=True)
    sampler.show()
    for name, (t, reason) in sorted(ended.items()):
        print(f"INFO {tag}: {name} ended {t - wall:.1f} s into the block: {reason}", flush=True)
    if not PLAIN:
        check(f"{tag}: nothing ended during the block", not ended, ended)
        if not LONG:  # there the connect() below times out, and is counted exactly
            check(f"{tag}: no connection aborted by a TCP timeout", now["TcpExtTCPAbortOnTimeout"] == counted["TcpExtTCPAbortOnTimeout"], now)
    recovered(tag, opened)
    if PLAIN:
        opening.kill()
        return
    try:
        said = opening.communicate(timeout=RECOVERY)[0].strip()
    except subprocess.TimeoutExpired:
        opening.kill()
        said = "still waiting"
    if "fork" in tag:
        # It is not inherited, and its address is the original's. The fork must end it, not send it.
        check(f"{tag}: a connection opening at the capture fails in the fork", said.startswith("failed"), said[-200:])
    elif LONG:
        # TCP gives a connect() up after about 130 seconds without an answer, in any network.
        check(f"{tag}: a connection opened during the block is made or times out", "made" in said or "TimeoutError" in said, said[-200:])
        ended = aborts()["TcpExtTCPAbortOnTimeout"] - counted["TcpExtTCPAbortOnTimeout"]
        check(f"{tag}: TCP gave up nothing but that connect()", ended == ("TimeoutError" in said), ended)
    else:
        check(f"{tag}: a connection opened during the block is made afterwards", said.startswith("made"), said[-200:])
    print(f"INFO {tag}: connect() during the block: {said[-200:]}", flush=True)


def gate(generation, watchdog):
    def close():
        for role in OLD:
            arm(role, generation, max_gate_seconds=watchdog)
        group.phases(generation, "armed")
        return time.monotonic()
    return close


def released(generation):
    def finish():
        check(f"{generation}: agents alive and still armed", all(status(r, generation)["phase"] == "armed" for r in OLD))
        for role in OLD:
            (ROOT / role / generation / "release").touch()
        group.phases(generation, "released")
    return finish


def main():
    for role in OLD:
        (ROOT / role).mkdir(parents=True)
        namespace(role, OLD[role])
    worker = Cable(OLD)
    worker.start()

    def cut():
        worker.cut = True
        return time.monotonic()
    hold("network outage of 30 s, no agent", 30, cut, lambda: setattr(worker, "cut", False))
    if PLAIN:
        for retries in (15, 30):
            for role in OLD:
                output(role, "sh", "-c", f"echo {retries} > /proc/sys/net/ipv4/tcp_retries2")
            hold(f"tcp_retries2={retries}, gate for 25 s", 25, gate(f"r{retries}", 60), released(f"r{retries}"))
        return 0
    if LONG:
        hold("watchdog after 300 s", 299, gate("watchdog300", 300), lambda: group.phases("watchdog300", "expired"), reopen=True)
        worker.done = True
        return 1 if failures else 0
    for seconds in (12, 30, 60):
        hold(f"release after {seconds} s", seconds, gate(f"release{seconds}", seconds + 30), released(f"release{seconds}"), reopen=True)
    for seconds in (12, 30, 60):
        name = f"watchdog{seconds}"
        hold(f"watchdog after {seconds} s", seconds - 1, gate(name, seconds), lambda n=name: group.phases(n, "expired"))

    def restore():
        for role in OLD:
            worker.assigned[role] = NEW[role]
        for role in OLD:
            address(role, NEW[role], OLD[role])
        group.phases("fork", "active")
    hold("fork after 60 s", 60, gate("fork", 90), restore)
    time.sleep(1.5)
    counters = {r: status(r, "fork")["counters"] for r in OLD}
    check("fork: no error, collision or malformed packet",
          not any(c[k] for c in counters.values() for k in ("errors", "collisions", "malformed")), counters)
    check("fork: only the connection that was opening used an original's address, and it was stopped",
          counters["a"]["unplanned"] > 0 and not counters["b"]["unplanned"] + counters["c"]["unplanned"], counters)
    worker.done = True
    return 1 if failures else 0


if __name__ == "__main__":
    assert os.getpid() < 5000 and Path("/parallax-disposable-vm").exists(), "only inside run.sh's VM"
    code = main()
    print("BLOCK-FAILURES " + json.dumps(failures), flush=True)
    sys.exit(code)
