#!/usr/bin/env python3
"""Phase 2B.1 live validation: three guests, six busy connections, one group fork.

  live_group.py checksums                     digests of everything the run depends on
  live_group.py run AGENT COMMIT AGENT_SHA256 RUNNER_SHA256
  live_group.py recover RUN                   after a killed runner: resume, release, clean up
  live_group.py judge RUN                     from saved evidence only; can be repeated

Creates only resources that carry the run's own tag. Needs the SSH tunnel on 127.0.0.1:7400.
docs/phase-2b-live.md has the acceptance criteria. Exit status: 0 every result PASS, 1 not, 2 the
clean-up needs a person.
"""
import contextlib
import hashlib
import io
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
TCP = HERE.parent / "tcp"
sys.path[:0] = [str(HERE), str(TCP)]
import arp  # noqa: E402
import packets  # noqa: E402
import tcp_proof  # noqa: E402
from check_agent import gateway_state  # noqa: E402
from plan import (BRANCHES, FLOWS, FORK_RANGE, FORKS, GIB, GUEST_MEMORY, NEW_GUESTS, NODES, PEAK, PENDING_PORT, PORT, ROLES,  # noqa: E402
                  accepted, arp_verdict, capture_of, established, host, leftovers, listed, overall, peak,
                  rows, server_view, unmirrored)

EVIDENCE = Path(os.environ.get("PARALLAX_EVIDENCE", Path.home() / "parallax-evidence"))
KEY = Path.home() / ".config/parallax/virtax-api-key"
LAB = os.environ.get("PARALLAX_LAB")  # set by lab/run.sh: a local stand-in answers instead of Virtax
IMAGE, BUILD = "docker.io/nicolaka/netshoot:v0.17", "f4b34be023851dd2"  # Virtax 0.1.19
M0 = {"mch_00000000000000000001", "mch_00000000000000000002"}
CODE, ROOT, GEN = "/opt/parallax", "/opt/parallax/group", "/opt/parallax/group/generation"
GUEST_FILES = [HERE / "guest.py", TCP / "tcp_proof.py", TCP / "agent_probe.py"]
SOURCES = sorted([*HERE.glob("*.py"), *TCP.glob("*.py")], key=lambda p: str(p.relative_to(HERE.parent)))
GATE_SECONDS, RECOVERY, MINIMUM, GOAL, READY = 60, 45, 20, 40, 10
EXPERIMENT, OPTIONAL, DIAGNOSE, CLEAN, LIMIT = 540, 420, 660, 870, 900  # seconds since the start
EARLIER = {
    "m1-20261224T162441Z": "5fb22fe8f03d3d53258b467a0f42fdbc26dc0385fd2fea0e0212c42458e9e759",
    "m1-final-20261224T165440Z": "8c1dc2dc07a8d320c19f329f61ae385d5293a04f091e14531fa53d7d6aee17b0",
    "phase2a.c8gYuekz/m1-final-20261224T172354Z": "c330356fe2519546efee8c0334a4201d409a40d2421ffc9959f96d23a08f121c",
    "phase2a.jrYvedcP/m1-final-20261224T174311Z": "8294682ae9d1fd83f9c0b70adc27a48ef37db2c1166403875f33ce29bceb12d3",
    "phase2a.exLd3H8Z/m1-final-20261224T181155Z": "8c7eb940e6c4a4c015c9e1d73903cd47bb69ba9d468cf4191810ea5f745ad330",
    "phase2b1-local-20261224T185538Z": "d1010ed693f2fc1c9110a59a42b616d29b1b657e46ef6648b15edaf253ddcb94",
    "phase2b1-live-20261224T204325Z": "80875c9e2e326feb56b75cb45981640523a075ba5bc51cd036c1807ea0a51aaf"}


class Stop(Exception):
    """The experiment cannot go on. Recovery, evidence and clean-up follow."""


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def runner_digest():
    listing = "".join(f"{sha256(p)}  {p.relative_to(HERE.parent)}\n" for p in SOURCES)
    return hashlib.sha256(listing.encode()).hexdigest(), listing


def together(function, items):
    """All at once; every one is finished before the first error is raised."""
    items = list(items)
    with ThreadPoolExecutor(min(max(len(items), 1), 8)) as pool:
        futures = [pool.submit(function, *(item if isinstance(item, tuple) else (item,))) for item in items]
    return [future.result() for future in futures]


class Run:
    def __init__(self, directory, deadline):
        self.dir, self.deadline, self.lock = Path(directory), deadline, threading.RLock()
        self.interrupted = None
        path = self.dir / "state.json"
        self.state = json.loads(path.read_text()) if path.exists() else {
            "start": time.time(), "tag": "p2b-" + secrets.token_hex(4), "made": [], "times": {}}

    # --- records
    def save(self, **changes):
        with self.lock:
            self.state.update(changes)
            temporary = self.dir / "state.tmp"
            temporary.write_text(json.dumps(self.state, indent=1) + "\n")
            temporary.replace(self.dir / "state.json")

    def elapsed(self):
        return time.time() - self.state["start"]

    def stamp(self, name):
        self.save(times={**self.state["times"], name: time.time()})
        print(f"[{self.elapsed():5.0f} s] {name}", flush=True)

    def write(self, name, value):
        path = self.dir / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value if isinstance(value, str) else json.dumps(value, indent=1) + "\n")

    def machine(self, branch, node):
        return self.state.get(f"{branch}-{node}")

    # --- Virtax
    def vx(self, *words, seconds=30, check=True, always=False):
        """`always`: for resuming the originals, which no deadline or signal may prevent."""
        left = seconds if always else self.deadline - self.elapsed()
        if self.interrupted and not always:
            raise Stop(self.interrupted)
        if left <= 0:
            raise Stop(f"deadline of this stage passed before: vx {' '.join(words[:3])}")
        began = time.time()
        try:
            done = subprocess.run(["vx", *words], capture_output=True, timeout=min(seconds, left),
                                  stdin=subprocess.DEVNULL, start_new_session=True)  # Ctrl-C is the runner's alone
            code, out, error = done.returncode, done.stdout, done.stderr.decode(errors="replace")
        except subprocess.TimeoutExpired:
            code, out, error = 124, b"", "timed out"
        error = "\n".join(line for line in error.splitlines() if "weak version" not in line)
        with self.lock, (self.dir / "commands.log").open("a") as log:
            log.write(json.dumps({"t": round(began, 3), "ms": round(1000 * (time.time() - began)), "rc": code,
                                  "vx": [w if len(w) < 600 else w[:600] + "..." for w in words],
                                  **({"stderr": error[-600:]} if code else {})}) + "\n")
        if check and code:
            raise Stop(f"vx {' '.join(words[:3])}: status {code}: {error[-300:]}")
        return out if check else (code, out)

    def json(self, *words, **options):
        return json.loads(self.vx(*words, "--json", **options))

    def items(self, kind):
        return self.json(kind, "list")[kind + "s"]

    def make(self, key, kind, *words, command=(), **options):
        """Recorded at once. A lost answer is found again by leftovers()."""
        made = json.loads(self.vx(kind, *words, "--name", f"{self.state['tag']}-{key}", "--tag", self.state["tag"],
                                  "--json", *(["--", *command] if command else []), **options))
        with self.lock:
            self.save(made=[*self.state["made"], [kind, made["id"]]], **{key: made["id"]})
        return made["id"]

    def exec(self, machine, *words, seconds=20, check=True):
        return self.vx("machine", "exec", machine, "--no-terminal", "--timeout", f"{seconds}s", "--", *words,
                       seconds=seconds + 5, check=check)

    def shell(self, machine, script, **options):
        return self.exec(machine, "sh", "-c", script, **options)

    def guest(self, machine, *words, **options):
        return self.exec(machine, "python3", f"{CODE}/guest.py", *map(str, words), **options)

    def start(self, machine, out, *words):
        self.shell(machine, f"setsid nohup {' '.join(words)} > {out} 2> {out}.err < /dev/null &")

    def put(self, machine, path, source, mode="644"):
        self.vx("machine", "fs", "write", machine, path, "--mode", mode, "--input", str(source))

    def get(self, machine, path, target):
        target = self.dir / target
        target.parent.mkdir(parents=True, exist_ok=True)
        self.vx("machine", "fs", "read", machine, path, "--output", str(target))

    def status(self, branch, node):
        return json.loads(self.vx("machine", "fs", "read", self.machine(branch, node), f"{GEN}/status.json"))

    def inspect(self, stage, branch, node):
        code, out = self.guest(self.machine(branch, node), "inspect", GEN, check=False)
        self.write(f"inspect/{stage}/{branch}-{node}.json", out.decode() if code == 0 else {"error": f"status {code}"})


# --- the experiment ----------------------------------------------------------

def preflight(run, agent, commit, agent_sha, runner_sha):
    git = lambda *words: subprocess.run(["git", "-C", str(HERE), *words], check=True, capture_output=True,
                                        text=True).stdout.strip()
    digest, listing = runner_digest()
    run.write("source.sha256", listing)
    for path in SOURCES:
        target = run.dir / "source" / path.relative_to(HERE.parent)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(path, target)
    facts = {"commit": git("rev-parse", "HEAD"), "dirty": git("status", "--porcelain"),
             "agent": sha256(agent), "runner": digest, "vx": sha256(shutil.which("vx")), "lab": bool(LAB)}
    run.write("versions.json", facts)
    if facts["dirty"] and not LAB:
        raise Stop("the working tree is not clean")
    if (facts["commit"], facts["agent"], facts["runner"]) != (commit, agent_sha, runner_sha):
        raise Stop(f"not the approved versions: {facts}")
    for name, wanted in EARLIER.items():
        if not LAB and sha256(EVIDENCE / name / "MANIFEST.sha256") != wanted:
            raise Stop(f"earlier evidence changed: {name}")
        if not LAB:
            subprocess.run(["sha256sum", "--quiet", "-c", "MANIFEST.sha256"], cwd=EVIDENCE / name, check=True)
    version, worker = run.json("cluster", "version"), run.json("node", "get", "worker-0")
    run.write("version.json", version)
    run.write("worker.json", worker)
    before = {kind: run.items(kind) for kind in ("machine", "disk", "point", "network")}
    run.write("before.json", before)
    asked = peak(before["machine"])
    free = worker["memoryTotal"] - worker["memoryInUse"]
    print(f"peak with six new guests: {asked['guests']} guests, {asked['memory'] / GIB:.1f} GiB, {asked['cpus']} "
          f"guest vCPUs on {worker['cpus']}; memory not in use {free / GIB:.1f} GiB, pool free "
          f"{worker['poolFree'] / GIB:.1f} GiB", flush=True)
    run.write("resources.json", {"peak": asked, "limit": PEAK, "free": free, "poolFree": worker["poolFree"]})
    for what, good in {
            "Virtax is 0.1.19": version["build"] == BUILD and not version["differing"],
            "the worker serves": (worker["health"], worker["membership"], worker["placement"])
            == ("alive", "serving", "included"),
            "only the Milestone 0 machines are here": {m["id"] for m in before["machine"]} == M0,
            "the peak is within the approved one": all(asked[k] <= PEAK[k] for k in PEAK),
            "memory for the new guests and 2 GiB more": free >= NEW_GUESTS * GUEST_MEMORY + 2 * GIB,
            "all guests fit without overcommitment": asked["memory"] <= worker["memoryTotal"] - 2 * GIB,
            "10 GiB in the pool beside what it keeps": worker["poolFree"] >= 42 * GIB}.items():
        print("ok  " if good else "FAIL", what, flush=True)
        if not good:
            raise Stop(f"preflight: {what}: no")


def set_up(run, agent):
    network = run.make("source-net", "network", "create")

    def boot(node):
        disk = run.make(f"source-disk-{node}", "disk", "from-image", IMAGE)
        run.vx("disk", "wait", disk, seconds=120)
    together(boot, NODES)

    def machine(node):
        made = run.make(f"original-{node}", "machine", "create", run.state[f"source-disk-{node}"], "--cpus", "1",
                        "--memory", "512M", "--net", f"eth0={network}", "--known-as", f"eth0={host(node)}",
                        "--egress", "eth0=none", "--wait", seconds=60, command=("sleep", "infinity"))
        run.save(**{f"address-{node}": address(run, made)})
        folders = [f"{ROOT}/{d}" for d in ("server", "generation", *(f.id for f in FLOWS), "pending")]
        run.shell(made, f"mkdir -p {' '.join(folders)}")
        for path in GUEST_FILES:
            run.put(made, f"{CODE}/{path.name}", path)
        run.put(made, f"{CODE}/parallax-agent", agent, "755")
    together(machine, NODES)
    run.stamp("guests-running")


def address(run, machine):
    devices = run.json("machine", "get", machine)["shape"]["devices"]
    return next(d["address"] for d in devices if d["name"] == "eth0")


def connect(run):
    python = f"python3 {CODE}/"

    def serve(node):
        m = run.machine("original", node)
        run.start(m, f"{ROOT}/tcpdump.log", "tcpdump", "-i", "any", "--immediate-mode", "-n", "-U", "-w",
                  f"{ROOT}/wire.pcap", "tcp", "port", str(PORT))
        run.start(m, f"{ROOT}/arpdump.log", "tcpdump", "-i", "any", "--immediate-mode", "-n", "-U", "-w",
                  f"{ROOT}/arp.pcap", "arp")
        run.start(m, f"{ROOT}/server.jsonl", python + "tcp_proof.py", "server", "--control", f"{ROOT}/server")
        if node == "b":
            run.start(m, f"{ROOT}/pending/server.jsonl", python + "guest.py", "pending-server", str(PENDING_PORT),
                      f"{ROOT}/pending/accept")
        run.shell(m, f"i=0; until grep -q listen {ROOT}/server.jsonl && [ -s {ROOT}/wire.pcap ] && [ -s {ROOT}/arp.pcap ]; "
                     "do i=$((i+1)); [ $i -lt 200 ] || exit 1; sleep 0.1; done", seconds=25)
    together(serve, NODES)

    def talk(flow):
        words = [run.state[f"address-{flow.server}"], "--interval", "0.2", "--control", f"{ROOT}/{flow.id}"]
        run.start(run.machine("original", flow.client), f"{ROOT}/{flow.id}/client.jsonl",
                  *([python + "guest.py", "client", str(flow.port)] if flow.port else [python + "tcp_proof.py", "client"]),
                  *words)
    together(talk, [(flow,) for flow in FLOWS])
    run.start(run.machine("original", "a"), f"{ROOT}/pending/client.jsonl", python + "guest.py", "pending-client",
              run.state["address-b"], str(PENDING_PORT))
    if not wait_messages(run, "original", "messages", 25, MINIMUM + 5):
        raise Stop("the connections did not start")
    run.stamp("baseline")


def wait_messages(run, branch, what, seconds, count):
    """One wait in each client guest, for all of its connections."""
    def one(node):
        logs = [f"{ROOT}/{flow.id}/client.jsonl" for flow in FLOWS if flow.client == node]
        code, out = run.guest(run.machine(branch, node), what, seconds, count, *logs, seconds=seconds + 10, check=False)
        return code == 0, node, out.decode().strip()
    results = together(one, [(n,) for n in NODES])
    if not all(good for good, *_ in results):
        print(f"{branch}: {count} messages ({what}) not reached in {seconds} s: {[r[1:] for r in results]}", flush=True)
    return all(good for good, *_ in results)


def arm(run):
    run.make("fork-net", "network", "create", "--range", FORK_RANGE)
    members = [{"name": host(n), "old": run.state[f"address-{n}"], "new": FORKS[n]} for n in NODES]
    generation = run.state["tag"]

    def one(node):
        run.write(f"config/{node}.json", {"version": 1, "generation": generation, "self": host(node),
                                          "members": members, "max_gate_seconds": GATE_SECONDS})
        m = run.machine("original", node)
        run.put(m, f"{GEN}/config.json", run.dir / f"config/{node}.json")
        run.save(armed=True)
        run.start(m, f"{ROOT}/supervisor.log", f"python3 {CODE}/guest.py", "launch", GEN, f"{CODE}/parallax-agent")
        phase(run, "original", node, "armed", 20)
        code, out = run.guest(m, "ready", GEN, READY, seconds=READY + 10, check=False)
        run.write(f"inspect/armed/original-{node}.json", out.decode() or {"error": f"status {code}"})
        if code:
            raise Stop(f"{node}: agent identity and attachments not confirmed within {READY} s")
    together(one, NODES)
    run.stamp("all-armed")
    reports = {n: json.loads((run.dir / f"inspect/armed/original-{n}.json").read_text()) for n in NODES}
    statuses = {host(n): r["status"]["value"] for n, r in reports.items()}
    odd = unmirrored(statuses)
    opening = {n: s["skipped"]["not_established"] for n, s in statuses.items()}
    if odd or any({"SYN_SENT", "SYN_RECV"} & set(states) for states in opening.values()):
        raise Stop(f"the ends do not agree: {odd} {opening}")
    if any(s["phase"] != "armed" for s in statuses.values()):
        raise Stop("an agent is no longer armed")


def phase(run, branch, node, wanted, seconds):
    """Wait inside the guest, so that the tunnel adds no delay."""
    script = (f"i=0; until grep -qE '\"phase\":\"({wanted}|failed|expired)\"' {GEN}/status.json 2>/dev/null || "
              f"[ -f {GEN}/agent-exit.json ]; do i=$((i+1)); [ $i -lt {seconds * 20} ] || exit 1; sleep 0.05; done; "
              f"grep -q '\"phase\":\"{wanted}\"' {GEN}/status.json")
    code, _ = run.shell(run.machine(branch, node), script, seconds=seconds + 5, check=False)
    if code:
        raise Stop(f"{branch} {node} did not become {wanted}")


def capture(run):
    sources = [(run.machine("original", n),) for n in NODES]
    try:
        run.stamp("pausing")
        together(lambda m: run.vx("machine", "pause", m, "--wait"), sources)
        run.stamp("all-paused")

        def one(node):
            point = run.make(f"point-{node}", "machine", "capture", run.machine("original", node))
            run.vx("point", "wait", point, seconds=60)
        together(one, NODES)
        run.stamp("points-ready")
    finally:
        # together() has waited for every capture, so none is cut short by this.
        together(lambda m: run.vx("machine", "resume", m, "--wait", always=True), sources)
    run.stamp("all-resumed")
    # Still armed after the capture, so armed at the capture.
    phases = together(lambda n: run.status("original", n)["phase"], NODES)
    if phases != ["armed"] * 3:
        raise Stop(f"a gate had opened by itself before the capture was complete: {phases}")
    release(run)
    run.stamp("originals-released")


def release(run):
    def one(node):
        run.shell(run.machine("original", node), f"touch {GEN}/release")
        phase(run, "original", node, "released", 10)
    together(one, NODES)


def fork(run):
    def one(node):
        disks = run.json("point", "get", run.state[f"point-{node}"])["disks"]
        boot = next(d["disk"] for d in disks if d["name"] == "boot")
        run.vx("disk", "wait", run.make(f"fork-disk-{node}", "disk", "copy", boot), seconds=60)
    together(one, NODES)
    run.stamp("forks-asked")

    def machine(node):
        run.make(f"fork-{node}", "machine", "create", run.state[f"fork-disk-{node}"], "--point", run.state[f"point-{node}"],
                 "--net", f"eth0={run.state['fork-net']}:{FORKS[node]}", "--known-as", f"eth0={host(node)}",
                 "--egress", "eth0=none", "--wait", seconds=60)
    together(machine, NODES)
    run.stamp("forks-running")
    try:
        together(lambda n: phase(run, "fork", n, "active", 20), NODES)
    finally:
        together(lambda n: run.inspect("restored", "fork", n), NODES)
    for node in NODES:
        status = run.status("fork", node)
        if not status["ready"] or status["address"] != FORKS[node] or address(run, run.machine("fork", node)) != FORKS[node]:
            raise Stop(f"fork {node} is not ready on its planned address: {status['phase']} {status['address']}")
    run.stamp("forks-active")


def collect(run, when, wire=False):
    """Clients first, so that the servers' logs cover them."""
    together(lambda b, f: run.get(run.machine(b, f.client), f"{ROOT}/{f.id}/client.jsonl", f"raw/{b}/{when}/{f.id}-client.jsonl"),
             [(b, f) for b in BRANCHES for f in FLOWS])
    together(lambda b, n: run.get(run.machine(b, n), f"{ROOT}/server.jsonl", f"raw/{b}/{when}/{n}-server.jsonl"),
             [(b, n) for b in BRANCHES for n in NODES])
    if wire:
        together(lambda b, n, k: run.get(run.machine(b, n), f"{ROOT}/{k}.pcap", f"raw/{b}/{when}/{n}-{k}.pcap"),
                 [(b, n, k) for b in BRANCHES for n in NODES for k in ("wire", "arp")])


def inspect_all(run, stage):
    together(lambda b, n: run.inspect(stage, b, n), [(b, n) for b in BRANCHES for n in NODES])


def observe(run):
    collect(run, "before")
    nonces = {b: {**{n: secrets.token_hex(16) for n in NODES}, **{f.id: secrets.token_hex(16) for f in FLOWS}}
              for b in BRANCHES}
    run.write("challenges.json", nonces)

    def place(branch, node):
        targets = [("server", nonces[branch][node])] + [(f.id, nonces[branch][f.id]) for f in FLOWS if f.client == node]
        run.shell(run.machine(branch, node), "; ".join(
            f"echo {nonce} > {ROOT}/{folder}/next && mv {ROOT}/{folder}/next {ROOT}/{folder}/challenge"
            for folder, nonce in targets))
    together(place, [(b, n) for b in BRANCHES for n in NODES])
    run.stamp("challenged")
    results = together(lambda b: wait_messages(run, b, "answered", RECOVERY, GOAL), BRANCHES)
    run.stamp("observed")
    run.save(goal=dict(zip(BRANCHES, results)))
    collect(run, "after", wire=True)
    # A new connection could resolve the gateway for a stalled one, so this comes first.
    inspect_all(run, "inherited")
    run.stamp("inherited-recorded")


def fresh(run):
    def one(flow):
        code, out = run.exec(run.machine("fork", flow.client), "python3", f"{CODE}/tcp_proof.py", "client",
                             host(flow.server), "--count", "1", seconds=15, check=False)
        run.write(f"probes/{flow.id}.jsonl", out.decode())
        if code:
            print(f"fresh connection for {flow.id}: status {code}", flush=True)
    for flow in FLOWS:
        one(flow)
    time.sleep(1.2)  # the agents report every second
    collect(run, "final", wire=True)
    inspect_all(run, "fresh")
    run.stamp("fresh-recorded")


def pending(run):
    """Reported apart: a connection the kernel had completed and no application had accepted."""
    def one(branch):
        run.shell(run.machine(branch, "b"), f"touch {ROOT}/pending/accept")
        run.shell(run.machine(branch, "a"), f"i=0; until [ $(grep -c '\"echo\"' {ROOT}/pending/client.jsonl) -ge 10 ]; do "
                  "i=$((i+1)); [ $i -lt 150 ] || exit 0; sleep 0.1; done")
        for node, role in (("a", "client"), ("b", "server")):
            run.get(run.machine(branch, node), f"{ROOT}/pending/{role}.jsonl", f"pending/{branch}-{role}.jsonl")
    together(one, BRANCHES)
    run.stamp("pending-recorded")


def attempt(run, branch, node, target, port, source="0.0.0.0", source_port=0):
    out = run.guest(run.machine(branch, node), "attempt", target, port, source, source_port, 3)
    return {"branch": branch, "node": node, **json.loads(out)}


def collide(run):
    """After the preservation evidence is saved. ab1 uses this very tuple on the wire."""
    tried = attempt(run, "fork", "a", FORKS["b"], PORT, FORKS["a"], 40001)
    alive = wait_messages(run, "fork", "advance", 20, 10)
    time.sleep(1.2)
    together(lambda n: run.inspect("collision", "fork", n), NODES)
    together(lambda n: run.get(run.machine("fork", n), f"{ROOT}/server.jsonl", f"raw/fork/collision/{n}-server.jsonl"), NODES)
    run.write("collision.json", {"attempt": tried, "inherited_advance": alive})
    run.stamp("collision-recorded")


def isolate(run):
    old = {n: run.state[f"address-{n}"] for n in NODES}
    tried = [attempt(run, "fork", "a", old["b"], PORT), attempt(run, "fork", "c", old["a"], PORT, old["c"], 45555),
             attempt(run, "original", "a", FORKS["b"], PORT), attempt(run, "original", "b", FORKS["c"], PORT)]
    alive = together(lambda b: wait_messages(run, b, "advance", 20, 10), BRANCHES)
    time.sleep(1.2)
    inspect_all(run, "isolation")
    together(lambda b, n: run.get(run.machine(b, n), f"{ROOT}/server.jsonl", f"raw/{b}/isolation/{n}-server.jsonl"),
             [(b, n) for b in BRANCHES for n in NODES])
    run.write("isolation.json", {"attempts": tried, "advance": dict(zip(BRANCHES, alive))})
    run.stamp("isolation-recorded")


# --- recovery and clean-up: each step is tried whatever happened before -------

def attempts(run, name, function, items):
    """Nothing here may keep the next step from being tried."""
    def one(*item):
        try:
            function(*item)
            return True
        except Exception as error:  # noqa: BLE001
            print(f"WARNING {name} {item}: {error}", flush=True)
            return False
    return all(together(one, [i if isinstance(i, tuple) else (i,) for i in items]))


def recover_originals(run):
    """Resume and release. An agent that nobody releases opens its gate itself after GATE_SECONDS."""
    def one(node):
        m = run.machine("original", node)
        if not m:
            return
        if run.json("machine", "get", m)["phase"] == "paused":
            run.vx("machine", "resume", m, "--wait", seconds=20)
        if run.state.get("armed"):
            run.shell(m, f"[ ! -f {GEN}/config.json ] || touch {GEN}/release; i=0; while pgrep parallax-agent > /dev/null; do "
                         "i=$((i+1)); [ $i -lt 100 ] || exit 1; sleep 0.1; done", seconds=15)
    good = attempts(run, "recovery of original", one, NODES)
    if run.state["times"].get("baseline"):
        good &= wait_messages(run, "original", "advance", 30, 5)
        print(f"originals resumed, released and talking: {good}", flush=True)
    run.save(originals_recovered=good)
    return good


def last_evidence(run):
    """From every guest on its own, before anything is removed."""
    def one(branch, node):
        m = run.machine(branch, node)
        if not m:
            return
        run.inspect("before-removal", branch, node)
        names = ["server.jsonl", "wire.pcap", "arp.pcap", "tcpdump.log.err",
                 *(["supervisor.log.err", "generation/status.json", "generation/agent.log", "generation/agent.stderr"]
                   if run.state.get("armed") else []),
                 *(f"{f.id}/client.jsonl" for f in FLOWS if f.client == node)]
        failed = 0
        for name in names:
            failed += not attempts(run, f"evidence {branch} {node}", lambda n: run.get(
                m, f"{ROOT}/{n}", f"last/{branch}-{node}/{n.replace('/', '-')}"), [name])
            if failed == 3:
                raise Stop("three files could not be read; asking for no more")
    attempts(run, "last evidence", one, [(b, n) for b in BRANCHES for n in NODES])


def clean_up(run):
    """Removes what this run recorded or tagged, never anything that was there before."""
    before = json.loads((run.dir / "before.json").read_text())
    known = {kind: {item["id"] for item in items} for kind, items in before.items()}

    def ours(kind):
        found = set(leftovers(known[kind], run.items(kind), run.state["tag"]))
        return sorted(found | ({i for k, i in run.state["made"] if k == kind} & {x["id"] for x in run.items(kind)}))

    def machine(m):
        run.vx("machine", "stop", m, "--wait", "--grace", "2s", seconds=30)
        run.vx("machine", "remove", m, "--disks", "all", seconds=30)
    good = True
    for _ in range(2):  # again for what a first refusal had held up
        good = attempts(run, "removal", machine, ours("machine"))
        # Captures are recorded as machine calls, so points are found by tag.
        for kind in ("point", "disk", "network"):
            good &= attempts(run, "removal", lambda i, k=kind: run.vx(k, "remove", i), ours(kind))
        if good:
            break
    for _ in range(5):  # a removal may take a moment to show
        after, report = {kind: run.items(kind) for kind in before}, {}
        for kind in before:
            one, two = ({item["id"]: item for item in side[kind]} for side in (before, after))
            report[kind] = {"left": sorted(set(two) - set(one)), "missing": sorted(set(one) - set(two)),
                            "changed": sorted(i for i in one.keys() & two.keys() if one[i] != two[i])}
        clean = not any(any(kinds.values()) for kinds in report.values())
        if clean:
            break
        time.sleep(2)
    run.write("after.json", after)
    run.write("clean-up.json", {"clean": clean, "inventory": report})
    print(f"clean-up: {'complete, Milestone 0 unchanged' if clean else report}", flush=True)
    return clean


def finish(run):
    """After success, failure or a signal. Order: traffic of the originals, evidence, removal."""
    steps = [("originals", recover_originals, DIAGNOSE), ("last evidence", last_evidence, DIAGNOSE), ("clean-up", clean_up, CLEAN)]
    results = {}
    for each in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(each, signal.SIG_IGN)  # nothing may interrupt this
    run.interrupted = None
    for name, step, deadline in steps:
        run.deadline = deadline
        try:
            results[name] = step(run)
        except Exception as error:  # noqa: BLE001
            print(f"WARNING {name}: {type(error).__name__}: {error}", flush=True)
            results[name] = False
    return bool(results["clean-up"])


def settle(run):
    """Calls of a killed runner go on by themselves. Let them end, and its captures with them, so
    that no original is resumed in the middle of one."""
    print("waiting for what the killed runner had begun", flush=True)
    time.sleep(10)
    known = {point["id"] for point in json.loads((run.dir / "before.json").read_text())["point"]}
    attempts(run, "capture under way", lambda p: run.vx("point", "wait", p, seconds=60),
             leftovers(known, run.items("point"), run.state["tag"]))


def experiment(agent, commit, agent_sha, runner_sha):
    os.umask(0o077)
    directory = EVIDENCE / time.strftime("phase2b1-live-%Y%m%dT%H%M%SZ", time.gmtime())
    directory.mkdir()
    run = Run(directory, EXPERIMENT)
    run.save()
    print(f"evidence: {directory}", flush=True)

    def interrupted(number, _frame):
        """Only a flag: calls under way end by themselves, and no new one of the experiment starts.
        Raising here could resume an original in the middle of its capture."""
        run.interrupted = run.interrupted or f"signal {number}"
    for each in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(each, interrupted)
    try:
        preflight(run, agent, commit, agent_sha, runner_sha)
    except Exception as error:  # noqa: BLE001
        run.save(stopped=f"preflight: {error}")
        print(f"STOP before anything was created: {error}", flush=True)
        return 1
    try:
        for step in (lambda r: set_up(r, agent), connect, arm, capture, fork, observe, fresh):
            step(run)
        for name, step in (("pending", pending), ("collision", collide), ("isolation", isolate)):
            if run.elapsed() > OPTIONAL:
                raise Stop(f"{name} and what follows skipped: {run.elapsed():.0f} s elapsed")
            step(run)
        if run.interrupted:
            raise Stop(run.interrupted)
    except Exception as error:  # noqa: BLE001
        run.save(stopped=f"{type(error).__name__}: {error}")
        print(f"STOP: {error}", flush=True)
    clean = finish(run)
    run.save(elapsed=round(run.elapsed()))
    print(f"CLOUD WORK DONE after {run.elapsed():.0f} s of {LIMIT}" + ("" if clean else "; CLEAN-UP INCOMPLETE"), flush=True)
    return conclude(run, clean)


def conclude(run, clean):
    verdict = judge(run.dir)
    files = sorted(p for p in run.dir.rglob("*") if p.is_file() and p.name != "MANIFEST.sha256")
    (run.dir / "MANIFEST.sha256").write_text("".join(f"{sha256(p)}  ./{p.relative_to(run.dir)}\n" for p in files))
    print(f"manifest: {sha256(run.dir / 'MANIFEST.sha256')}", flush=True)
    return 2 if not clean else 0 if all(v == "PASS" for v in verdict.values()) else 1


# --- judgement, from saved evidence only -------------------------------------

class Missing(Exception):
    pass


def judge(directory):
    root = Path(directory)
    sections = {"MAIN": judge_main, "PENDING-ACCEPT": judge_pending, "COLLISION": judge_collision,
                "ISOLATION": judge_isolation, "CLEAN-UP": judge_clean_up}
    verdict, report = {}, {}
    for section, function in sections.items():
        checks = []

        def check(name, test, control=False):
            """`test` returns (good, detail). What cannot be read is not evidence of a fault."""
            try:
                good, detail = test()
                result = "PASS" if good else "INCONCLUSIVE" if control else "FAIL"
            except (Missing, OSError, KeyError, IndexError, TypeError, ValueError, StopIteration) as error:
                name_of = Path(error.filename).relative_to(root) if getattr(error, "filename", None) else error
                result, detail = "INCONCLUSIVE", f"no evidence: {type(error).__name__} {name_of}"
            checks.append({"check": name, "result": result, "control": control, "detail": detail})
        function(root, check)
        verdict[section], report[section] = overall(checks), checks
    lines = []
    for section, checks in report.items():
        lines += [f"RESULT {section}: {verdict[section]}"]
        lines += [f"  {c['result']:<12} {c['check']}" + (f": {c['detail']}" if c["detail"] != "" else "") for c in checks]
    state = json.loads((root / "state.json").read_text())
    if state.get("stopped"):
        lines.append(f"STOPPED EARLY: {state['stopped']}")
    (root / "verdict.txt").write_text("\n".join(lines) + "\n")
    (root / "verdict.json").write_text(json.dumps({"verdict": verdict, "checks": report}, indent=1) + "\n")
    print("\n".join(lines), flush=True)
    return verdict


def reader(root):
    state = json.loads((root / "state.json").read_text())
    old = {n: state.get(f"address-{n}") for n in NODES}

    def inspected(stage, branch, node):
        report = json.loads((root / f"inspect/{stage}/{branch}-{node}.json").read_text())
        if "error" in report:
            raise Missing(f"{stage} {branch} {node}: {report['error']}")
        return report
    return state, old, inspected


def flow_directory(root, flow, old):
    """The layout the accepted verifiers read, for one connection."""
    out = root / "flows" / flow.id
    shutil.rmtree(out, ignore_errors=True)
    nonces = json.loads((root / "challenges.json").read_text())
    client = {b: {w: (root / f"raw/{b}/{w}/{flow.id}-client.jsonl").read_text() for w in ("before", "after", "final")
                  if (root / f"raw/{b}/{w}").exists()} for b in BRANCHES}
    first = next(r for r in rows(client["original"]["before"]) if r["event"] == "ack")
    port = rows(client["original"]["before"])[0]["sock"]["local"][1]
    probe_path = root / f"probes/{flow.id}.jsonl"
    probe = probe_path.read_text() if probe_path.exists() else ""
    also = [r["connection"] for r in rows(probe) if r["event"] == "ack"]
    addresses = [old[flow.client], old[flow.server], FORKS[flow.client], FORKS[flow.server]]
    for branch in BRANCHES:
        (out / branch).mkdir(parents=True)
        for when, text in client[branch].items():
            (out / branch / f"client-{when}.jsonl").write_text(text)
            log = (root / f"raw/{branch}/{when}/{flow.server}-server.jsonl").read_text()
            wanted = [first["connection"], *(also if branch == "fork" and when == "final" else [])]
            (out / branch / f"server-{when}.jsonl").write_text(server_view(log, wanted))
        for role, node in zip(ROLES, (flow.client, flow.server)):
            data = (root / f"raw/{branch}/after/{node}-wire.pcap").read_bytes()
            (out / f"wire-{branch}-{role}.pcap").write_bytes(capture_of(data, (port, PORT), addresses))
    (out / "fork/probe.jsonl").write_text(probe)
    (out / "challenges.json").write_text(json.dumps(
        {b: {"client": nonces[b][flow.id], "server": nonces[b][flow.server]} for b in BRANCHES}))
    (out / "plan.json").write_text(json.dumps(dict(
        self_old=old[flow.client], self_new=FORKS[flow.client], self_port=port,
        peer_old=old[flow.server], peer_new=FORKS[flow.server], peer_port=PORT)))
    return out, port


def quietly(function, *arguments):
    """The accepted verifiers print their facts. Keep them, and raise what they raise."""
    said = io.StringIO()
    with contextlib.redirect_stdout(said):
        result = function(*arguments)
    return result, said.getvalue().strip()


def judge_main(root, check):
    state, old, inspected = reader(root)
    check("the experiment ran through its main part", lambda: (
        "fresh-recorded" in state["times"], state.get("stopped", "")), control=True)
    armed = lambda n: inspected("armed", "original", n)
    peers = lambda n: {host(m): old[m] for m in NODES if m != n}

    def discovered(node):
        report = armed(node)
        found = listed(report["status"]["value"])
        kernel = established([report["tcp"]["value"], report["tcp6"].get("value", "")], old[node], peers(node))
        return found == kernel, f"agent {len(found)}, kernel's own table {len(kernel)}" + (
            "" if found == kernel else f"; differing {sorted(set(found.items()) ^ set(kernel.items()))}")

    def expected():
        wanted = set()
        for flow in FLOWS:
            port = rows((root / f"raw/original/before/{flow.id}-client.jsonl").read_text())[0]["sock"]["local"][1]
            wanted |= {(host(flow.client), port, host(flow.server), PORT), (host(flow.server), PORT, host(flow.client), port)}
        seen = {(host(n), *end) for n in NODES for end in listed(armed(n)["status"]["value"])}
        extra = {end for end in seen - wanted if PENDING_PORT not in (end[1], end[3])}
        return wanted <= seen and not extra, f"{len(wanted)} ends of {len(FLOWS)} busy connections"
    for node in NODES:
        check(f"discovery on {node} equals the kernel's table", lambda n=node: discovered(n))
    check("discovery lists every busy connection and no other", expected)
    check("both ends list every connection", lambda: (
        not unmirrored({host(n): armed(n)["status"]["value"] for n in NODES}), ""))
    check("originals released, gates removed, agents ended with 0", lambda: (all(
        (s := inspected("inherited", "original", n))["status"]["value"]["phase"] == "released"
        and s["status"]["value"]["gate"] == "removed" and s["exit"]["value"] == {"returncode": 0}
        for n in NODES), ""), control=True)

    built = {}
    for flow in FLOWS:
        def build(f=flow):
            built[f.id] = flow_directory(root, f, old)
            return True, ""
        check(f"{flow.id}: evidence complete", build, control=True)

        def original(f=flow):
            out = built[f.id][0]
            nonces = json.loads((out / "challenges.json").read_text())["original"]
            try:
                seen, _ = quietly(tcp_proof.check_branch, out / "original", nonces, MINIMUM)
            except tcp_proof.Rejected as error:
                return False, str(error)
            return True, f"{len(seen['client'][1])} messages, longest silence {seen['gap']:.1f} s"
        check(f"{flow.id}: original pair undisturbed (control)", original, control=True)

        def logs(f=flow):
            out = built[f.id][0]
            try:
                _, said = quietly(tcp_proof.check_fork, out, json.loads((out / "challenges.json").read_text()), MINIMUM)
            except tcp_proof.Rejected as error:
                return False, str(error).replace(str(root), "")
            return True, said.splitlines()[-1]
        check(f"{flow.id}: one socket, no message missing, own challenges, fresh connection by name", logs)

        def wire(f=flow):
            try:
                _, said = quietly(packets.check, built[f.id][0], False)
            except packets.Failed as error:
                return False, str(error)
            except packets.Inconclusive as error:
                raise Missing(str(error)) from None
            return True, "; ".join(re.sub(r" bytes before the capture| without a gap", "", s) for s in said.splitlines())
        check(f"{flow.id}: bytes continue on the wire, no handshake or reset, all translated", wire)

        def recovery(f=flow):
            log = rows(inspected("restored", "fork", f.client)["log"]["value"])
            active = next(r["t"] for r in log if r["event"] == "active")
            paths = [built[f.id][0] / b / "client-after.jsonl" for b in BRANCHES]
            own = rows(paths[1].read_text())[tcp_proof.shared_prefix(*paths):]  # not from before the capture
            acks = [r["t"] for r in own if r["event"] == "ack"]
            first = next((t for t in acks if t > active), None)
            if first is None:
                return False, "no message after activation"
            return first - active <= RECOVERY, f"{first - active:.2f} s after activation"
        check(f"{flow.id}: first message within {RECOVERY} s", recovery)
    check(f"{GOAL} challenged messages on every connection within {RECOVERY} s", lambda: (state["goal"]["fork"], ""))
    took = lambda: state["times"]["observed"] - state["times"]["forks-running"]
    check("the same by the runner's clock, from the forks' start", lambda: (took() <= RECOVERY, f"{took():.1f} s"))
    check("the same in the originals (control)", lambda: (state["goal"]["original"], ""), control=True)

    def served(branch, when):
        found = {n: accepted((root / f"raw/{branch}/{when}/{n}-server.jsonl").read_text()) for n in NODES}
        wanted = {n: sum(f.server == n for f in FLOWS) * (2 if (branch, when) == ("fork", "final") else 1) for n in NODES}
        return {n: len(set(c)) for n, c in found.items()} == wanted == {n: len(c) for n, c in found.items()}, f"{wanted}"
    check("servers accepted nothing else before the fresh connections", lambda: served("fork", "after"))
    check("and one more for each fresh connection", lambda: served("fork", "final"))
    check("originals accepted nothing new (control)", lambda: served("original", "final"), control=True)

    def quiet(branch):
        """No SYN, FIN or RST for an inherited connection in anything captured after the capture."""
        for flow in FLOWS:
            out, port = built[flow.id]
            for role, node in zip(ROLES, (flow.client, flow.server)):
                data = (root / f"raw/{branch}/final/{node}-wire.pcap").read_bytes()
                ends = [old[flow.client], old[flow.server], FORKS[flow.client], FORKS[flow.server]]
                path = out / f"final-{branch}-{role}.pcap"
                path.write_bytes(capture_of(data, (port, PORT), ends))
                seen = packets.packets(packets.records(path), port)
                flags = [p for p in seen if p.flags & (packets.SYN | packets.FIN | packets.RST)]
                if len(flags) != 2:
                    return False, f"{flow.id} {role}: {len(flags) - 2} beyond the first handshake"
        return True, ""
    check("no later handshake, close or reset on inherited connections", lambda: quiet("fork"))

    def apart(branch, others):
        for node in NODES:
            path = root / f"raw/{branch}/final/{node}-wire.pcap"
            raw = packets.records(path)
            if branch == "fork":
                raw = raw[packets.common(packets.records(root / f"raw/original/final/{node}-wire.pcap"), raw):]
            strange = [p for p in packets.packets(raw, PORT) if {p.src, p.dst} & set(others)]
            if strange:
                return False, f"{node}: {len(strange)} packets such as {strange[0].src} > {strange[0].dst}"
        return True, ""
    check("no packet of a fork carries an original's address", lambda: apart("fork", old.values()))
    check("no packet of an original carries a fork's address", lambda: apart("original", FORKS.values()))

    for node in NODES:
        def same(n=node):
            before, report = armed(n), inspected("inherited", "fork", n)
            was, now = before["launch"]["value"], report["process"]["value"]
            good = before["identity"] and report["identity"] and was["pid"] == now["pid"] and was["started"] == now["started"]
            return good, f"pid {now['pid']}, started {now['started']}, confirmed {was['waited']} s after its start"
        check(f"fork {node}: same agent process as before the capture", same)

        def attached(n=node):
            was, now = (r["attachments"]["value"] for r in (armed(n), inspected("inherited", "fork", n)))
            good = was == now and sorted(now) == ["egress", "ingress"] and all(len(v) == 1 for v in now.values())
            return good, ", ".join(f"{d} {[(x['link_id'], x['prog_id']) for x in v]}" for d, v in now.items())
        check(f"fork {node}: same ingress and egress attachments", attached)

        def healthy(n=node):
            report = inspected("inherited", "fork", n)
            status = report["status"]["value"]
            good = (report["exit"] == {"value": None} and report["stderr"]["value"] == ""
                    and status["phase"] == "active" and status["ready"] and status["gate"] == "open")
            return good, "" if good else f"{status['phase']}, {report['exit']}, {report['stderr']['value'][-200:]}"
        check(f"fork {node}: agent active, no error", healthy)

        def counters(n=node, stage="inherited"):
            status = inspected(stage, "fork", n)["status"]["value"]
            total, flows = status["counters"], status["flows"]
            busy = [f for f in flows if PENDING_PORT not in (f["local_port"], f["peer_port"])]
            gaps = [total[w] - sum(f[w] for f in flows) for w in ("rx", "tx")]
            good = (all(f["rx"] and f["tx"] and f["state"] == "inherited" for f in busy)
                    and len(busy) == sum(n in (f.client, f.server) for f in FLOWS)
                    and all(0 <= gap <= 50 for gap in gaps)
                    and not any(total[k] for k in ("collisions", "errors", "unplanned", "malformed"))
                    and bool(total["fresh"]) == (stage == "fresh"))
            return good, json.dumps(total)
        check(f"fork {node}: every connection translated both ways, no fault, nothing fresh yet", counters)
        check(f"fork {node}: fresh connections pass and are counted apart", lambda n=node, c=counters: c(n, "fresh"))

        def resolved(n=node):
            raw = packets.records(root / f"raw/fork/after/{n}-arp.pcap")
            raw = raw[packets.common(packets.records(root / f"raw/original/after/{n}-arp.pcap"), raw):]
            report = inspected("inherited", "fork", n)
            gateway, known = gateway_state(report)
            log = rows(inspected("restored", "fork", n)["log"]["value"])
            active = next(r["t"] for r in log if r["event"] == "active")
            if report["arp_announce"]["value"]["effective"] != 2:
                return False, "arp_announce is not 2"
            result, detail = arp_verdict(arp.arps(raw), gateway, active, FORKS[n], known)
            if result == "INCONCLUSIVE":
                raise Missing(detail)
            return result == "PASS", detail
        check(f"fork {node}: gateway resolved from its new address before any fresh connection", resolved)
    check("the gates held traffic", lambda: (sum(
        inspected("inherited", "original", n)["status"]["value"]["counters"]["gated"] for n in NODES) > 0, ", ".join(
        f"{n} {inspected('inherited', 'original', n)['status']['value']['counters']['gated']}" for n in NODES)))
    check("originals' settings unchanged", lambda: (all(
        inspected("inherited", "original", n)["arp_announce"]["value"] == armed(n)["arp_announce"]["value"]
        and inspected("inherited", "original", n)["reserved_ports"] == armed(n)["reserved_ports"] for n in NODES), ""))


def judge_pending(root, check):
    _, old, inspected = reader(root)

    def before():
        ends = [f for n in ("a", "b") for f in inspected("armed", "original", n)["status"]["value"]["flows"]
                if PENDING_PORT in (f["local_port"], f["peer_port"])]
        server = [f for f in ends if f["local_port"] == PENDING_PORT]
        return len(ends) == 2 and server[0]["inode"] == 0, f"{len(ends)} ends listed, server inode {[f['inode'] for f in server]}"
    check("discovered while no application had accepted it", before, control=True)
    wanted = [f"queued {n}\n" for n in range(1, 6)] + [f"later {n}\n" for n in range(6, 11)]
    for branch in ("original", "fork"):
        def carried(b=branch):
            client, server = (rows((root / f"pending/{b}-{role}.jsonl").read_text()) for role in ROLES)
            got = [r["text"] for r in server if r["event"] == "line"], [r["text"] for r in client if r["event"] == "echo"]
            sockets = {(r["sock"]["inode"], r["sock"]["cookie"], *r["sock"]["local"]) for r in client if "sock" in r}
            accepts = [r["sock"]["peer"] for r in server if r["event"] == "accept"]
            good = got == (wanted, wanted) and len(sockets) == 1 and len(accepts) == 1 and accepts[0][0] == old["a"]
            return good, f"{len(got[0])} of 10 lines arrived, {len(got[1])} came back, {len(sockets)} client socket"
        check(f"{branch}: accepted late, with its queued data, and goes on", carried, control=branch == "original")


def judge_collision(root, check):
    _, _, inspected = reader(root)
    record = lambda: json.loads((root / "collision.json").read_text())
    count = lambda stage, n: inspected(stage, "fork", n)["status"]["value"]["counters"]
    check("the program could bind the inherited port", lambda: (record()["attempt"].get("bound", False), ""), control=True)
    check("the new connection was refused", lambda: (not record()["attempt"]["connected"], record()["attempt"].get("error", "")))
    check("counted as collision where it was sent, and nowhere else", lambda: (
        count("collision", "a")["collisions"] > count("fresh", "a")["collisions"] == 0
        and not count("collision", "b")["collisions"] and not count("collision", "c")["collisions"],
        f"a {count('collision', 'a')['collisions']}"))
    check("no server accepted it", lambda: (all(
        accepted((root / f"raw/fork/collision/{n}-server.jsonl").read_text())
        == accepted((root / f"raw/fork/final/{n}-server.jsonl").read_text()) for n in NODES), ""))
    check("every inherited connection goes on beside it", lambda: (record()["inherited_advance"], ""))
    check("no classifier error, agents active", lambda: (all(
        not count("collision", n)["errors"] and inspected("collision", "fork", n)["status"]["value"]["ready"] for n in NODES), ""))


def judge_isolation(root, check):
    _, old, inspected = reader(root)
    record = lambda: json.loads((root / "isolation.json").read_text())
    check("no fork reaches an original, no original reaches a fork", lambda: (
        len(record()["attempts"]) == 4 and not any(a["connected"] for a in record()["attempts"]),
        ", ".join(f"{a['branch']} {a['node']} > {a['host']}: {a.get('error', 'connected')}" for a in record()["attempts"])))
    check("nothing arrived on the other side", lambda: (all(
        accepted((root / f"raw/{b}/isolation/{n}-server.jsonl").read_text())
        == accepted((root / f"raw/{b}/final/{n}-server.jsonl").read_text()) for b in BRANCHES for n in NODES), ""))
    count = lambda stage, n: inspected(stage, "fork", n)["status"]["value"]["counters"]
    check("the forks' own agents stopped their attempts", lambda: (all(
        count("isolation", n)["unplanned"] > count("fresh", n)["unplanned"] for n in ("a", "c")),
        f"a {count('isolation', 'a')['unplanned']}, c {count('isolation', 'c')['unplanned']}"))
    check("inherited connections go on in both branches", lambda: (all(record()["advance"].values()), ""))
    check("no classifier error", lambda: (not any(count("isolation", n)["errors"] for n in NODES), ""))


def judge_clean_up(root, check):
    state = json.loads((root / "state.json").read_text())
    check("originals resumed, released and talking", lambda: (state["originals_recovered"], ""))
    record = lambda: json.loads((root / "clean-up.json").read_text())
    check("nothing left, nothing missing, Milestone 0 unchanged", lambda: (record()["clean"], "" if record()["clean"] else record()["inventory"]))
    check(f"within {LIMIT} s", lambda: (state["elapsed"] <= LIMIT, f"{state['elapsed']} s"))


def main(words):
    if words[:1] == ["checksums"]:
        digest, listing = runner_digest()
        print(listing + f"runner {digest}")
        return 0
    if words[:1] == ["judge"] and len(words) == 2:
        return 0 if all(v == "PASS" for v in judge(words[1]).values()) else 1
    if not (words[:1] == ["run"] and len(words) == 5 or words[:1] == ["recover"] and len(words) == 2):
        print(__doc__)
        return 2
    os.environ["VIRTAX_API"] = "127.0.0.1"
    if not LAB:
        os.environ["VIRTAX_API_KEY"] = KEY.read_text().strip()
    if words[0] == "run":
        return experiment(Path(words[1]).resolve(strict=True), *words[2:])
    run = Run(words[1], DIAGNOSE)
    if not (run.dir / "before.json").exists():
        print("nothing had been created")
        return 0
    run.save(start=time.time() - EXPERIMENT, stopped=run.state.get("stopped", "the runner was killed"))
    settle(run)
    return conclude(run, finish(run))  # no elapsed time: the time limit cannot be judged


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
