#!/usr/bin/env python3
"""Phase 2B.2 live validation: two guests, one busy connection, one group fork, driven through the
registered Virtax guest service `parallax-agent`.

  live_service.py checksums                                      digests of everything the run depends on
  live_service.py run COMMIT IMAGE_DIGEST BINARY_SHA256 RUNNER_SHA256
  live_service.py recover RUN                                     after a killed runner: resume, release, clean up
  live_service.py judge RUN                                       from saved evidence only; can be repeated

Creates only resources that carry the run's own tag, and never registers, configures or changes
the service or the cluster: its registration is someone else's prerequisite, checked before
anything is made. Needs the SSH tunnel on 127.0.0.1:7400. Exit status: 0 every section PASS, 1
not, 2 the clean-up needs a person.

Evidence goes to PARALLAX_EVIDENCE (default ~/parallax-evidence). Virtax is reached only through
`vx` on PATH, with one JSON message on standard input for a service call. With PARALLAX_LAB set a
local stand-in may answer in its place, and the API key, the clean tree and the earlier evidence
are not asked for.
"""
import hashlib
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "group"), str(HERE.parent / "tcp")]
import arp  # noqa: E402
import live_group  # noqa: E402
import packets  # noqa: E402
import plan  # noqa: E402
import tcp_proof  # noqa: E402
from check_agent import gateway_state  # noqa: E402
from live_group import Missing, Stop, attempts, sha256, together  # noqa: E402
from plan import (BRANCHES, FORK_RANGE, GIB, PORT, ROLES, accepted, arp_verdict, capture_of,  # noqa: E402
                  host, overall, rows, unmirrored)

EVIDENCE, LAB, KEY = live_group.EVIDENCE, live_group.LAB, live_group.KEY
IMAGE, BUILD, M0, CODE = live_group.IMAGE, live_group.BUILD, live_group.M0, live_group.CODE
ROOT = "/opt/parallax/run"  # the fixture's logs and captures, in a guest
# Virtax 0.1.19: init starts the service's command with this socket as its last argument
# (guest/init/src/services.rs: SOCKETS, Places::socket, Keeper::start).
STATE, SOCKET, SERVICE = "/run/parallax-agent", "/run/virtax/services/parallax-agent.sock", "parallax-agent"
RPC = "/parallax.agent.v1.Agent/"
COMMAND = ["/bin/parallax-agent", "service", STATE]
HOOK = "after-start-from-point"  # as `vx guest-service get --json` names it (cli/src/services.rs)
NODES, FLOW = ("a", "b"), "ab1"
FORKS = {n: plan.FORKS[n] for n in NODES}
SOURCES = sorted([HERE / "live_service.py", HERE / "probe.py",
                  *(p for folder in ("group", "tcp") for p in (HERE.parent / folder).glob("*.py")
                    if not p.name.startswith("test_"))], key=lambda p: str(p.relative_to(HERE.parent)))
GUEST_FILES = [*live_group.GUEST_FILES, HERE / "probe.py"]
GATE_SECONDS, RECOVERY, MINIMUM, GOAL = 60, 45, 20, 40  # seconds and messages
HELD = 30  # seconds after which no capture begins, so that it ends before the watchdog
READY, SETTLE = 30, 10  # seconds: the service after a guest starts, the worker after Arm
EXPERIMENT, DIAGNOSE, CLEAN, LIMIT = 600, 750, 870, 900  # seconds since the start
EARLIER = {**live_group.EARLIER,
           "phase2b1-live-20261225T043035Z": "333fb9638d9e551d064e5d40a9fe49663f80c3fb4ad9f0828cba90ae4b85158b",
           "phase2b2-offline.KBb08pD9": "fe9e3ccaee5175a0515a8416f624a45af106d5123c8eab85e142d06d1bdd9cf3",
           "phase2b2-live-20261225T201544Z": "2fdd7674acd5faf0eb95095d589774b11dead4840a9182ffdb5e2f4d4686807b"}
# vx ends with the class of the guest's refusal (cli/src/failure.rs): 3 missing, 4 conflict
MISSING, CONFLICT = 3, 4
VOLATILE = ("sequence", "t", "counters")  # what moves while traffic flows


def runner_digest():
    listing = "".join(f"{sha256(p)}  {p.relative_to(HERE.parent)}\n" for p in SOURCES)
    return hashlib.sha256(listing.encode()).hexdigest(), listing


class Run(live_group.Run):
    def call(self, machine, method, request, seconds=20, always=False, check=True):
        """One JSON message to the guest service and one back (cli/src/inside.rs: Call). `request`
        is sent as it is when given in bytes: an identical Arm must be byte for byte. A refusal is
        vx's exit status and its error text."""
        words = ["machine", "call", machine, SERVICE, RPC + method]
        data = request if isinstance(request, bytes) else json.dumps(request).encode()
        left = seconds if always else self.deadline - self.elapsed()
        if self.interrupted and not always:
            raise Stop(self.interrupted)
        if left <= 0:
            raise Stop(f"deadline of this stage passed before: vx {' '.join(words)}")
        began = time.time()
        try:
            done = subprocess.run(["vx", *words], input=data, capture_output=True, timeout=min(seconds, left),
                                   start_new_session=True)
            code, out, error = done.returncode, done.stdout, done.stderr.decode(errors="replace")
        except subprocess.TimeoutExpired:
            code, out, error = 124, b"", "timed out"
        error = "\n".join(line for line in error.splitlines() if "weak version" not in line)
        with self.lock, (self.dir / "commands.log").open("a") as log:
            log.write(json.dumps({"t": round(began, 3), "ms": round(1000 * (time.time() - began)), "rc": code,
                                  "vx": words, "stdin": data[:600].decode(errors="replace"),
                                  **({"stderr": error[-600:]} if code else {})}) + "\n")
        if check and code:
            raise Stop(f"vx {' '.join(words)}: status {code}: {error[-300:]}")
        return out if check else (code, out, error)


# --- preflight, before anything is created ------------------------------------

def preflight(run, commit, image_digest, binary_sha, runner_sha):
    git = lambda *words: subprocess.run(["git", "-C", str(HERE), *words], check=True, capture_output=True,
                                        text=True).stdout.strip()
    digest, listing = runner_digest()
    run.write("source.sha256", listing)
    for path in SOURCES:
        target = run.dir / "source" / path.relative_to(HERE.parent)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(path, target)
    hexes = re.compile(r"[0-9a-f]{64}")
    facts = {"commit": git("rev-parse", "HEAD"), "dirty": git("status", "--porcelain"), "runner": digest,
             "vx": sha256(shutil.which("vx")), "lab": bool(LAB), "image": image_digest, "binary": binary_sha}
    run.write("versions.json", facts)
    if not (hexes.fullmatch(image_digest) and hexes.fullmatch(binary_sha)):
        raise Stop(f"not SHA-256 digests: {image_digest} {binary_sha}")
    if facts["dirty"] and not LAB:
        raise Stop("the working tree is not clean")
    if (facts["commit"], facts["runner"]) != (commit, runner_sha):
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
    code, out = run.vx("guest-service", "get", SERVICE, "--json", check=False)  # 3: no such guest service
    service = json.loads(out) if code == 0 else {}
    run.write("service.json", {"rc": code, "service": service})
    free = worker["memoryTotal"] - worker["memoryInUse"]
    pinned = re.fullmatch(r"[^@\s]+@sha256:" + image_digest, service.get("image") or "")
    for what, good in {
            "Virtax is 0.1.19": version["build"] == BUILD and not version["differing"],
            "the worker serves": (worker["health"], worker["membership"], worker["placement"])
            == ("alive", "serving", "included"),
            "only the Milestone 0 machines are here": {m["id"] for m in before["machine"]} == M0,
            "both of them run": all(m["phase"] == "running" for m in before["machine"]),
            "4 GiB of worker memory is unused": free >= 4 * GIB,
            "42 GiB of the pool is free": worker["poolFree"] >= 42 * GIB,
            f"the guest service {SERVICE} is registered": code == 0 and service.get("name") == SERVICE,
            "its image is pinned to the approved manifest digest": bool(pinned),
            "its command starts the service": service.get("command") == COMMAND,
            f"it has the hook {HOOK} alone": service.get("hooks") == [HOOK]}.items():
        print("ok  " if good else "FAIL", what, flush=True)
        if not good:
            raise Stop(f"preflight: {what}: no" + (f": status {code}" if "registered" in what else ""))


def set_up(run):
    network = run.make("source-net", "network", "create")

    def boot(node):
        disk = run.make(f"source-disk-{node}", "disk", "from-image", IMAGE)
        run.vx("disk", "wait", disk, seconds=120)
    together(boot, NODES)

    def machine(node):
        made = run.make(f"original-{node}", "machine", "create", run.state[f"source-disk-{node}"], "--cpus", "1",
                        "--memory", "512M", "--net", f"eth0={network}", "--known-as", f"eth0={host(node)}",
                        "--egress", "eth0=none", "--service", SERVICE, "--wait", seconds=60,
                        command=("sleep", "infinity"))
        run.save(**{f"address-{node}": live_group.address(run, made)})
        run.shell(made, f"mkdir -p {ROOT}/server {ROOT}/{FLOW}")
        for path in GUEST_FILES:
            run.put(made, f"{CODE}/{path.name}", path)
    together(machine, NODES)
    run.stamp("guests-running")
    together(lambda n: service_ready(run, n), NODES)
    together(lambda n: confirm_binary(run, n, "ready"), NODES)
    run.stamp("services-ready")


def service_ready(run, node):
    """Bounded. Virtax's init starts the service and tells it the machine's ID; only then may it arm."""
    m, polls, end = run.machine("original", node), [], time.monotonic() + READY
    while True:
        code, out, error = run.call(m, "Status", {}, check=False)
        view = json.loads(out) if code == 0 else {"error": f"status {code}: {error[-200:]}"}
        polls.append(view)
        if code == 0 and view.get("configured") and view.get("worker") == "idle" \
                and view.get("configured_machine") == m:
            run.write(f"service/ready/original-{node}.json", {"polls": polls, "view": view})
            return view
        if time.monotonic() > end:
            run.write(f"service/ready/original-{node}.json", {"polls": polls, "view": view})
            raise Stop(f"{node}: the service is not configured and idle within {READY} s: {view}")
        time.sleep(0.3)


def confirm_binary(run, node, stage):
    """The service process is the approved program, by /proc/PID/exe in the init's /proc."""
    report = inspect(run, stage, "original", node)
    service = report.get("service", {})
    good = (service.get("confirmed") and report.get("service_sha256", {}).get("value") == run.state["binary"]
            and service.get("argv", [None, None, None])[1:3] == COMMAND[1:])
    if not good:
        raise Stop(f"{node}: the service is not confirmed as the approved binary: "
                   f"{report.get('service_sha256')} {service.get('argv')} {service.get('error', '')}")
    if stage == "ready" and report.get("kernel") != {"value": {"ingress": [], "egress": []}}:
        raise Stop(f"{node}: eth0 is not shown free of classifiers before Arm: {report.get('kernel')}")


def confirm_processes(run, node):
    """Nothing is paused or captured until both processes are confirmed on every guest."""
    confirm_binary(run, node, "armed")
    report = json.loads((run.dir / f"inspect/armed/original-{node}.json").read_text())
    parent, worker, service = (report.get("worker_parent", {}).get("value", {}), report.get("worker", {}),
                               report["service"])
    if (not attached(report) or parent.get("parent") != service.get("pid") or not worker.get("confirmed")
            or worker.get("argv", [None, None])[1:2] != ["service-group"]):
        raise Stop(f"{node}: the worker is not the service's confirmed child with one program in each direction: "
                   f"{parent} {report.get('attachments')} {report.get('kernel')} {report.get('worker')}")


def connect(run):
    python = f"python3 {CODE}/"

    def serve(node):
        m = run.machine("original", node)
        run.start(m, f"{ROOT}/tcpdump.log", "tcpdump", "-i", "any", "--immediate-mode", "-n", "-U", "-w",
                  f"{ROOT}/wire.pcap", "tcp", "port", str(PORT))
        run.start(m, f"{ROOT}/arpdump.log", "tcpdump", "-i", "any", "--immediate-mode", "-n", "-U", "-w",
                  f"{ROOT}/arp.pcap", "arp")
        run.start(m, f"{ROOT}/server.jsonl", python + "tcp_proof.py", "server", "--control", f"{ROOT}/server")
        run.shell(m, f"i=0; until grep -q listen {ROOT}/server.jsonl && [ -s {ROOT}/wire.pcap ] "
                     f"&& [ -s {ROOT}/arp.pcap ]; "
                     "do i=$((i+1)); [ $i -lt 200 ] || exit 1; sleep 0.1; done", seconds=25)
    together(serve, NODES)
    run.start(run.machine("original", "a"), f"{ROOT}/{FLOW}/client.jsonl", python + "tcp_proof.py", "client",
              run.state["address-b"], "--interval", "0.2", "--control", f"{ROOT}/{FLOW}")
    if not wait_messages(run, "original", "messages", MINIMUM + 5, 25):
        raise Stop("the connection did not start")
    run.stamp("baseline")


def wait_messages(run, branch, what, seconds, count):
    """In the client's guest, so that the tunnel adds no delay."""
    code, out = run.guest(run.machine(branch, "a"), what, seconds, count, f"{ROOT}/{FLOW}/client.jsonl",
                          seconds=seconds + 10, check=False)
    if code:
        print(f"{branch}: {count} messages ({what}) not reached in {seconds} s: "
              f"{out.decode().strip()[-300:]}", flush=True)
    return code == 0


def config(run, node, generation, members):
    return (json.dumps({"version": 1, "generation": generation, "self": host(node), "members": members,
                        "max_gate_seconds": GATE_SECONDS}, indent=1) + "\n").encode()


def polled(run, machine, request, good, seconds, name=None, always=False):
    """Status until `good(view)` holds. Every answer is kept; the last is returned."""
    polls, end = [], time.monotonic() + seconds
    while True:
        code, out, error = run.call(machine, "Status", request, check=False, always=always)
        view = json.loads(out) if code == 0 else {"error": f"status {code}: {error[-200:]}"}
        polls.append({"t": time.time(), "view": view})
        if code == 0 and good(view):
            break
        if time.monotonic() > end:
            break
        time.sleep(0.3)
    if name:
        run.write(name, polls)
    return view, polls


def armed(view):
    status = view.get("status") or {}
    return view.get("worker") == "running" and status.get("phase") == "armed" and status.get("gate") == "closed"


def beating(sequences):
    """The sequences of the ready polls, over at least three of them, went on."""
    return len(sequences) >= 3 and sequences[-1] > sequences[0]


def arm(run):
    run.make("fork-net", "network", "create", "--range", FORK_RANGE)
    members = [{"name": host(n), "old": run.state[f"address-{n}"], "new": FORKS[n]} for n in NODES]
    run.save(generation=run.state["tag"], armed=True)
    generation = run.state["generation"]
    run.stamp("arming")
    for node in NODES:
        (run.dir / "config").mkdir(exist_ok=True)
        (run.dir / f"config/{node}.json").write_bytes(config(run, node, generation, members))

    def one(node):
        m = run.machine("original", node)
        answer = json.loads(run.call(m, "Arm", (run.dir / f"config/{node}.json").read_bytes()))
        run.write(f"service/armed/{node}-answer.json", answer)
        view, _ = polled(run, m, {"generation": generation}, armed, SETTLE, f"service/armed/{node}-polls.json")
        if not armed(view):
            raise Stop(f"{node} is not armed within {SETTLE} s: {view}")
        confirm_processes(run, node)
    together(one, NODES)
    run.stamp("all-armed")
    statuses = {host(n): json.loads((run.dir / f"inspect/armed/original-{n}.json").read_text())["status"]["value"]
                for n in NODES}
    opening = ({"SYN_SENT", "SYN_RECV"} & set(s["skipped"]["not_established"]) for s in statuses.values())
    if unmirrored(statuses) or any(opening):
        raise Stop(f"the ends do not agree: {unmirrored(statuses)}")
    prove(run)


def held_and_run(report):
    """The links the worker holds are the ones the kernel runs on eth0, and the only ones."""
    kernel = report.get("kernel", {}).get("value")
    return kernel is not None and report.get("attachments", {}).get("value") == {
        direction: [{k: link[k] for k in ("link_id", "prog_id")} for link in links] for direction, links in kernel.items()}


def attached(report):
    links = report.get("attachments", {}).get("value", {})
    return (report.get("worker", {}).get("confirmed") and sorted(links) == ["egress", "ingress"]
            and all(len(v) == 1 for v in links.values()) and held_and_run(report))


def steady(view):
    """The service's answer without what moves while traffic flows."""
    status = {k: v for k, v in (view.get("status") or {}).items() if k not in VOLATILE}
    status["flows"] = [{k: v for k, v in flow.items() if k not in ("rx", "tx")} for flow in status.get("flows", [])]
    return {**{k: v for k, v in view.items() if k != "status"}, "status": status}


def processes(report):
    """Both processes as the guest showed them, the worker's attachments and the kernel's."""
    def one(name):
        value = report.get(name, {})
        return {k: value.get(k) for k in ("pid", "started", "exe", "argv")} if value.get("confirmed") else None
    return {"service": one("service"), "worker": one("worker"),
            "attachments": report.get("attachments", {}).get("value"), "kernel": report.get("kernel", {}).get("value")}


def fingerprint(run, branch, node):
    """What no refusal may change."""
    view = json.loads(run.call(run.machine(branch, node), "Status", {"generation": run.state["generation"]}))
    report = inspect(run, "refusals", branch, node)
    return {"view": steady(view), "guest": processes(report)}


def prove(run):
    """Before the capture: what the service must refuse, and that a refusal changes nothing.
    Short, because every original's watchdog is running."""
    generation = run.state["generation"]
    unknown = {"generation": generation + "-unknown"}

    def one(node):
        m, data = run.machine("original", node), (run.dir / f"config/{node}.json").read_bytes()
        changed = json.loads(data)
        changed["members"][1]["new"] = "10.70.32.99"
        other = json.loads(data)
        other["generation"] = generation + "-other"
        asked = [("again", "Arm", data, 0, ""),
                 ("changed plan", "Arm", json.dumps(changed).encode(), CONFLICT, "another plan"),
                 ("another generation", "Arm", json.dumps(other).encode(), CONFLICT, "another generation is running"),
                 ("unknown generation", "Status", unknown, MISSING, "not found"),
                 ("unknown generation", "Release", unknown, MISSING, "not found")]
        records, after = [], fingerprint(run, "original", node)
        for name, method, request, want, reason in asked:
            before = after
            code, out, error = run.call(m, method, request, check=False)
            after = fingerprint(run, "original", node)
            records.append({"call": f"{method} {name}", "rc": code, "want": want, "reason": reason,
                             "stderr": error[-300:], "answer": out.decode(errors="replace")[-3000:],
                             "same": before == after, "before": before, "after": after})
            run.write(f"service/refusals/original-{node}.json", records)
            if code != want:
                raise Stop(f"{node}: {method} ({name}) ended with status {code}, not {want}: {error[-200:]}")
        return all(record["same"] for record in records)
    same = together(one, NODES)
    run.save(refusals_same=dict(zip(NODES, same)))
    run.stamp("refusals-proved")


def inspect(run, stage, branch, node):
    code, out = run.exec(run.machine(branch, node), "python3", f"{CODE}/probe.py", "inspect", STATE,
                         run.state.get("generation", "-"), seconds=20, check=False)
    run.write(f"inspect/{stage}/{branch}-{node}.json", out.decode() if code == 0 else {"error": f"status {code}"})
    return json.loads(out) if code == 0 else {"error": f"status {code}"}


def capture(run):
    sources = [(run.machine("original", n),) for n in NODES]
    held = time.time() - run.state["times"]["arming"]
    if held > HELD:
        raise Stop(f"the gates have been closed for {held:.0f} s; a capture after {HELD} s comes too near the watchdog")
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
    views = together(lambda n: polled(run, run.machine("original", n), {"generation": run.state["generation"]},
                                      armed, 5, f"service/resumed/{n}.json"), NODES)
    if not all(armed(view) for view, _ in views):
        raise Stop("a gate had opened by itself before the capture was complete: discard the capture "
                   f"{[view.get('status', {}).get('phase') for view, _ in views]}")
    release(run)
    run.stamp("originals-released")


def release(run, always=False):
    """Release through the service, originals only. Returns each last Status."""
    def one(node):
        m = run.machine("original", node)
        answer = json.loads(run.call(m, "Release", {"generation": run.state["generation"]}, always=always))
        ended = lambda view: view.get("worker") == "exited"
        view, polls = polled(run, m, {"generation": run.state["generation"]}, ended, 15,
                              f"service/released/{node}.json", always=always)
        return {"answer": answer, "last": view}
    return together(one, NODES)


def fork(run):
    def disks(node):
        disks = run.json("point", "get", run.state[f"point-{node}"])["disks"]
        boot = next(d["disk"] for d in disks if d["name"] == "boot")
        run.vx("disk", "wait", run.make(f"fork-disk-{node}", "disk", "copy", boot), seconds=60)
    together(disks, NODES)
    run.stamp("forks-asked")
    # A machine made from a point takes what it runs from the point, and vx refuses --service beside
    # --point (cli/src/making.rs: Making::start, not_from_point). Virtax's init adopts the captured
    # service in the fork (guest/init/src/services.rs: Services::resume).
    def machine(node):
        run.make(f"fork-{node}", "machine", "create", run.state[f"fork-disk-{node}"], "--point",
                 run.state[f"point-{node}"], "--net", f"eth0={run.state['fork-net']}:{FORKS[node]}",
                 "--known-as", f"eth0={host(node)}",
                 "--egress", "eth0=none", "--wait", seconds=60)
    together(machine, NODES)
    run.stamp("forks-running")

    def ready(node):
        def good(view):
            status = view.get("status") or {}
            return (view.get("worker") == "running" and view.get("ready") and status.get("phase") == "active"
                    and view.get("generation") == run.state["generation"] and status.get("address") == FORKS[node]
                    and view.get("restore_hook_seen"))
        # The heartbeat must go on: one ready answer is not a fork that works. The worker reports
        # every second, so the sequence is compared over the whole time of the polls.
        polls, end = [], time.monotonic() + READY
        while True:
            view, more = polled(run, run.machine("fork", node), {"generation": run.state["generation"]}, good, 2)
            polls += more
            running = [p["view"]["status"]["sequence"] for p in polls if good(p["view"])]
            if good(view) and beating(running) or time.monotonic() > end:
                break
        run.write(f"service/fork/{node}-polls.json", polls)
        if not good(view) or not beating(running):
            raise Stop(f"fork {node} is not active with an advancing sequence within {READY} s: {view}")
        if live_group.address(run, run.machine("fork", node)) != FORKS[node]:
            raise Stop(f"fork {node} is not on its planned address")
    together(ready, NODES)
    run.stamp("forks-ready")
    together(lambda n: inspect(run, "restored", "fork", n), NODES)
    refuse_forks(run)


def refuse_forks(run):
    """On a fork, Release and Arm must be refused, and the translation must go on."""
    generation = run.state["generation"]

    def one(node):
        m = run.machine("fork", node)
        fresh = json.loads((run.dir / f"config/{node}.json").read_bytes())
        fresh["generation"] = generation + "-fresh"
        asked = [("Release", "Release", {"generation": generation}, CONFLICT, "originals only"),
                 ("Arm of a new generation", "Arm", json.dumps(fresh).encode(), CONFLICT, "original guest address")]
        records, after = [], fingerprint(run, "fork", node)
        for name, method, request, want, reason in asked:
            before = after
            code, out, error = run.call(m, method, request, check=False)
            after = fingerprint(run, "fork", node)
            records.append({"call": name, "rc": code, "want": want, "reason": reason, "stderr": error[-300:],
                             "answer": out.decode(errors="replace")[-3000:], "same": before == after,
                             "before": before, "after": after})
            run.write(f"service/refusals/fork-{node}.json", records)
        return wait_messages(run, "fork", "advance", 20, 5)
    advance = dict(zip(NODES, together(one, NODES)))
    for node in NODES:
        path = run.dir / f"service/refusals/fork-{node}.json"
        path.write_text(json.dumps([*json.loads(path.read_text()), {"advance": advance[node]}]))
    run.stamp("fork-refusals-proved")


def collect(run, when, wire=False):
    """The client first, so that the servers' logs cover it."""
    for branch in BRANCHES:
        run.get(run.machine(branch, "a"), f"{ROOT}/{FLOW}/client.jsonl", f"raw/{branch}/{when}/{FLOW}-client.jsonl")
    together(lambda b, n: run.get(run.machine(b, n), f"{ROOT}/server.jsonl", f"raw/{b}/{when}/{n}-server.jsonl"),
             [(b, n) for b in BRANCHES for n in NODES])
    if wire:
        together(lambda b, n, k: run.get(run.machine(b, n), f"{ROOT}/{k}.pcap", f"raw/{b}/{when}/{n}-{k}.pcap"),
                [(b, n, k) for b in BRANCHES for n in NODES for k in ("wire", "arp")])


def observe(run):
    collect(run, "before")
    nonces = {b: {n: secrets.token_hex(16) for n in NODES} | {FLOW: secrets.token_hex(16)} for b in BRANCHES}
    run.write("challenges.json", nonces)

    def place(branch, node):
        targets = [("server", nonces[branch][node])] + ([(FLOW, nonces[branch][FLOW])] if node == "a" else [])
        run.shell(run.machine(branch, node), "; ".join(
            f"echo {nonce} > {ROOT}/{folder}/next && mv {ROOT}/{folder}/next {ROOT}/{folder}/challenge"
            for folder, nonce in targets))
    together(place, [(b, n) for b in BRANCHES for n in NODES])
    run.stamp("challenged")
    results = together(lambda b: wait_messages(run, b, "answered", RECOVERY, GOAL), BRANCHES)
    run.stamp("observed")
    run.save(goal=dict(zip(BRANCHES, results)))
    collect(run, "after", wire=True)
    together(lambda b, n: inspect(run, "inherited", b, n), [(b, n) for b in BRANCHES for n in NODES])
    run.stamp("inherited-recorded")


def fresh(run):
    code, out = run.exec(run.machine("fork", "a"), "python3", f"{CODE}/tcp_proof.py", "client", host("b"),
                         "--count", "1", seconds=15, check=False)
    run.write("probes/ab1.jsonl", out.decode())
    if code:
        print(f"fresh connection: status {code}", flush=True)
    time.sleep(1.2)  # the worker reports every second
    collect(run, "final", wire=True)
    together(lambda b, n: inspect(run, "fresh", b, n), [(b, n) for b in BRANCHES for n in NODES])
    run.stamp("fresh-recorded")


# --- recovery and clean-up: each step is tried whatever happened before -------

def recover_originals(run):
    """Resume, then Release through the service. A worker that nobody releases opens its gate
    itself after GATE_SECONDS."""
    def one(node):
        m = run.machine("original", node)
        if not m:
            return
        code, out = run.vx("machine", "get", m, "--json", check=False, always=True)
        if code == 0 and json.loads(out)["phase"] == "paused":
            run.vx("machine", "resume", m, "--wait", seconds=20, always=True)
        if run.state.get("generation"):
            release_one(run, node)
    good = attempts(run, "recovery of original", one, NODES)
    if run.state["times"].get("baseline"):
        good &= wait_messages(run, "original", "advance", 30, 5)
        print(f"originals resumed, released and talking: {good}", flush=True)
    run.save(originals_recovered=good)
    return good


def release_one(run, node):
    """As release(), for one original, with nothing that a deadline or a signal may prevent."""
    m = run.machine("original", node)
    try:
        code, _, _ = run.call(m, "Release", {"generation": run.state["generation"]}, always=True, check=False)
    except Stop:
        return  # the call did not end in time; the worker opens its gate itself
    ended = lambda view: view.get("worker") == "exited"
    polled(run, m, {"generation": run.state["generation"]}, ended, 15, f"service/recovered/{node}.json", always=True)


def last_evidence(run):
    """From every guest on its own, before anything is removed."""
    def one(branch, node):
        m = run.machine(branch, node)
        if not m:
            return
        inspect(run, "before-removal", branch, node)
        names = ["server.jsonl", "wire.pcap", "arp.pcap", "tcpdump.log.err",
                 *([f"{FLOW}/client.jsonl"] if node == "a" else []),
                 *(f"generations/{run.state['generation']}/{n}" for n in ("status.json", "config.json", "worker.stderr")
                   if run.state.get("generation"))]
        failed = 0
        for name in names:
            failed += not attempts(run, f"evidence {branch} {node}", lambda n: run.get(
                m, f"{ROOT}/{n}" if not n.startswith("generations/") else f"{STATE}/{n}",
                f"last/{branch}-{node}/{n.replace('/', '-')}"), [name])
            if failed == 3:
                raise Stop("three files could not be read; asking for no more")
    attempts(run, "last evidence", one, [(b, n) for b in BRANCHES for n in NODES])


def finish(run):
    """After success, failure or a signal. Order: traffic of the originals, evidence, removal."""
    steps = [("originals", recover_originals, DIAGNOSE), ("last evidence", last_evidence, DIAGNOSE),
             ("clean-up", live_group.clean_up, CLEAN)]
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


def experiment(commit, image_digest, binary_sha, runner_sha):
    os.umask(0o077)
    directory = EVIDENCE / time.strftime(f"phase2b2-{'lab' if LAB else 'live'}-%Y%m%dT%H%M%SZ", time.gmtime())
    directory.mkdir()
    run = Run(directory, EXPERIMENT)
    run.save(binary=binary_sha, image=image_digest)
    print(f"evidence: {directory}", flush=True)

    def interrupted(number, _frame):
        """Only a flag: calls under way end by themselves, and no new one of the experiment starts.
        Raising here could resume an original in the middle of its capture."""
        run.interrupted = run.interrupted or f"signal {number}"
    for each in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(each, interrupted)
    try:
        preflight(run, commit, image_digest, binary_sha, runner_sha)
    except Exception as error:  # noqa: BLE001
        run.save(stopped=f"preflight: {error}")
        print(f"STOP before anything was created: {error}", flush=True)
        return 1
    try:
        for step in (set_up, connect, arm, capture, fork, observe, fresh):
            if run.elapsed() > EXPERIMENT:
                raise Stop(f"no step of the experiment starts after {EXPERIMENT} s: {run.elapsed():.0f} s elapsed")
            step(run)
        if run.interrupted:
            raise Stop(run.interrupted)
    except Exception as error:  # noqa: BLE001
        run.save(stopped=f"{type(error).__name__}: {error}")
        print(f"STOP: {error}", flush=True)
    clean = finish(run)
    run.save(elapsed=round(run.elapsed()))
    print(f"CLOUD WORK DONE after {run.elapsed():.0f} s of {LIMIT}" + ("" if clean else "; CLEAN-UP INCOMPLETE"),
          flush=True)
    return conclude(run, clean)


def conclude(run, clean):
    verdict = judge(run.dir)
    files = sorted(p for p in run.dir.rglob("*") if p.is_file() and p.name != "MANIFEST.sha256")
    (run.dir / "MANIFEST.sha256").write_text("".join(f"{sha256(p)}  ./{p.relative_to(run.dir)}\n" for p in files))
    print(f"manifest: {sha256(run.dir / 'MANIFEST.sha256')}", flush=True)
    return 2 if not clean else 0 if all(v == "PASS" for v in verdict.values()) else 1


# --- judgement, from saved evidence only -------------------------------------

def judge(directory):
    root = Path(directory)
    sections = {"MAIN": judge_main, "SERVICE": judge_service, "CLEAN-UP": judge_clean_up}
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
        try:
            function(root, check)
        except (Missing, OSError, KeyError, IndexError, TypeError, ValueError, StopIteration) as error:  # noqa: BLE001
            name_of = Path(error.filename).relative_to(root) if getattr(error, "filename", None) else error
            checks.append({"check": "the section's evidence could be read", "result": "INCONCLUSIVE", "control": False,
                           "detail": f"no evidence: {type(error).__name__} {name_of}"})
        verdict[section], report[section] = overall(checks), checks
    lines = []
    for section, checks in report.items():
        lines += [f"RESULT {section}: {verdict[section]}"]
        lines += [f"  {c['result']:<12} {c['check']}" + (f": {c['detail']}" if c["detail"] != "" else "")
                  for c in checks]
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

    def kept(name):
        """One JSON document of the service's answers, as the runner kept it."""
        path = root / "service" / name
        if not path.exists():
            raise Missing(f"service/{name}")
        return json.loads(path.read_text())
    return state, old, inspected, kept


def judge_main(root, check):
    state, old, inspected, kept = reader(root)

    def ran():
        return "fresh-recorded" in state["times"], state.get("stopped", "")
    check("the experiment ran through its main part", ran, control=True)
    flow = plan.Flow(FLOW, "a", "b", 0)

    built = {}

    def build():
        built["out"] = live_group.flow_directory(root, flow, old)
        return True, ""
    check("ab1: evidence complete", build, control=True)

    def original():
        out = built["out"][0]
        nonces = json.loads((out / "challenges.json").read_text())["original"]
        try:
            seen, _ = live_group.quietly(tcp_proof.check_branch, out / "original", nonces, MINIMUM)
        except tcp_proof.Rejected as error:
            return False, str(error)
        return True, f"{len(seen['client'][1])} messages, longest silence {seen['gap']:.1f} s"
    check("ab1: original pair undisturbed (control)", original, control=True)

    def logs():
        out = built["out"][0]
        probe = root / f"probes/{FLOW}.jsonl"
        if not probe.exists() or '"event":"connect"' not in probe.read_text():
            raise Missing(f"probes/{FLOW}.jsonl: no fresh connection was recorded")
        try:
            challenges = json.loads((out / "challenges.json").read_text())
            _, said = live_group.quietly(tcp_proof.check_fork, out, challenges, MINIMUM)
        except tcp_proof.Rejected as error:
            return False, str(error).replace(str(root), "")
        return True, said.splitlines()[-1]
    check("ab1: one socket, no message missing, own challenges, fresh connection by name", logs)

    def wire():
        try:
            _, said = live_group.quietly(packets.check, built["out"][0], False)
        except packets.Failed as error:
            return False, str(error)
        except packets.Inconclusive as error:
            raise Missing(str(error)) from None
        return True, "; ".join(re.sub(r" bytes before the capture| without a gap", "", s) for s in said.splitlines())
    check("ab1: bytes continue on the wire, no handshake or reset, all translated", wire)

    def activation(node):
        """This guest's own clock when its worker was first seen `active`, by its status. The forks' clocks differ."""
        polls = kept(f"fork/{node}-polls.json")
        active = [p for p in polls if (p["view"].get("status") or {}).get("phase") == "active"]
        if not active:
            raise Missing(f"fork {node} never reported active")
        return next(p["view"]["status"]["t"] for p in active)

    def recovery():
        active = activation("a")  # the client's guest
        paths = [built["out"][0] / b / "client-after.jsonl" for b in BRANCHES]
        own = rows(paths[1].read_text())[tcp_proof.shared_prefix(*paths):]  # not from before the capture
        acks = [r["t"] for r in own if r["event"] == "ack"]
        first = next((t for t in acks if t > active), None)
        if first is None:
            return False, "no message after activation"
        return first - active <= RECOVERY, f"{first - active:.2f} s after activation"
    check(f"ab1: first message within {RECOVERY} s of activation", recovery)
    check(f"{GOAL} challenged messages on the connection within {RECOVERY} s", lambda: (state["goal"]["fork"], ""))
    took = lambda: state["times"]["observed"] - state["times"]["forks-asked"]
    check(f"the same by the runner's clock, from asking for the forks", lambda: (took() <= RECOVERY, f"{took():.1f} s"))
    check("the same in the original (control)", lambda: (state["goal"]["original"], ""), control=True)

    def served(branch, when):
        found = {n: accepted((root / f"raw/{branch}/{when}/{n}-server.jsonl").read_text()) for n in NODES}
        wanted = {"a": 0, "b": 1 + ((branch, when) == ("fork", "final"))}
        return ({n: len(set(c)) for n, c in found.items()} == wanted == {n: len(c) for n, c in found.items()},
                f"{wanted}")
    check("the fork's server accepted nothing else before the fresh connection", lambda: served("fork", "after"))
    check("and one more for the fresh connection", lambda: served("fork", "final"))
    check("originals accepted nothing new (control)", lambda: served("original", "final"), control=True)

    def quiet(branch):
        """No SYN, FIN or RST for the inherited connection in anything captured after the capture."""
        out, port = built["out"]
        for role, node in zip(ROLES, ("a", "b")):
            data = (root / f"raw/{branch}/final/{node}-wire.pcap").read_bytes()
            ends = [old["a"], old["b"], FORKS["a"], FORKS["b"]]
            path = out / f"final-{branch}-{role}.pcap"
            path.write_bytes(capture_of(data, (port, PORT), ends))
            seen = packets.packets(packets.records(path), port)
            flags = [p for p in seen if p.flags & (packets.SYN | packets.FIN | packets.RST)]
            if len(flags) != 2:
                return False, f"{role}: {len(flags) - 2} beyond the first handshake"
        return True, ""
    check("no later handshake, close or reset on the inherited connection", lambda: quiet("fork"))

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

    def resolved(node):
        raw = packets.records(root / f"raw/fork/after/{node}-arp.pcap")
        raw = raw[packets.common(packets.records(root / f"raw/original/after/{node}-arp.pcap"), raw):]
        report = inspected("inherited", "fork", node)
        gateway, known = gateway_state(report)
        if report["arp_announce"]["value"]["effective"] != 2:
            return False, f"arp_announce is {report['arp_announce']['value']}, not 2"
        result, detail = arp_verdict(arp.arps(raw), gateway, activation(node), FORKS[node], known)
        if result == "INCONCLUSIVE":
            raise Missing(detail)
        return result == "PASS", detail
    for node in NODES:
        check(f"fork {node}: gateway resolved from its new address before the fresh connection",
              lambda n=node: resolved(n))

    def held():
        found = {n: gated(n) for n in NODES}
        return sum(found.values()) > 0, str(found)

    def gated(n):  # an armed worker does not report again before it is released or active
        return inspected("inherited", "fork", n)["status"]["value"]["counters"]["gated"]
    check("the gates held traffic", held)



def judge_service(root, check):
    state, old, inspected, kept = reader(root)
    generation = state.get("generation")

    def refusal(record):
        """Refused with the wanted status, for the wanted reason, and nothing changed."""
        same = bool(record.get("before")) and record.get("before") == record.get("after")
        good = record["rc"] == record["want"] and same
        if record["want"] != 0:
            good = good and record["reason"] in record["stderr"]
        return good, (f"status {record['rc']}, wanted {record['want']}: {record['stderr'].strip()[-160:]}; "
                      f"{'unchanged' if same else 'state not shown unchanged'}")

    for node in NODES:
        def ready(n=node):
            view = kept(f"ready/original-{n}.json")["view"]
            good = (view.get("configured") and view.get("worker") == "idle"
                    and view.get("configured_machine") == state[f"original-{n}"])
            return good, (f"configured {view.get('configured')}, worker {view.get('worker')}, "
                          f"machine {view.get('configured_machine')}")
        check(f"original {node}: the service is configured for this machine and idle", ready)

        def binary(n=node):
            report = inspected("ready", "original", n)
            return (report["service"].get("confirmed") and report["service_sha256"].get("value") == state["binary"]
                    and report["service"]["argv"][1:3] == COMMAND[1:]), (
                f"{report.get('service_sha256', {}).get('value')} {report['service'].get('argv')}")
        check(f"original {node}: the service runs the approved binary", binary)

        def was_armed(n=node):
            answer, status = kept(f"armed/{n}-answer.json"), inspected("armed", "original", n)["status"]["value"]
            good = (answer.get("generation") == generation and answer.get("worker") == "running"
                    and status["phase"] == "armed" and status["gate"] == "closed"
                    and status["address"] == old[n] and status["generation"] == generation)
            return good, f"{answer.get('worker')}, {status['phase']}, {status['gate']}, {status['address']}"
        check(f"original {node}: armed through the service, gate closed", was_armed)

        def child(n=node):
            report = inspected("armed", "original", n)
            worker_parent = report.get("worker_parent", {}).get("value", {})
            service, worker = report["service"], report["worker"]
            good = (attached(report) and service.get("confirmed") and worker.get("confirmed")
                    and worker_parent.get("parent") == service.get("pid")
                    and worker["argv"][1] == "service-group"
                    and report.get("worker_sha256", {}).get("value") == state["binary"])
            return good, (f"worker {worker.get('pid')} parent {worker_parent.get('parent')}, "
                          f"service {service.get('pid')}")
        check(f"original {node}: both processes confirmed, the worker is the service's child, the same binary", child)

    statuses = {host(n): inspected("armed", "original", n)["status"]["value"] for n in NODES}
    odd = unmirrored(statuses)
    opening = {n: s["skipped"]["not_established"] for n, s in statuses.items()}
    check("both ends list the connection, neither reports an opening handshake", lambda: (
        not odd and not any({"SYN_SENT", "SYN_RECV"} & set(states) for states in opening.values()) and all(
            len(s["flows"]) == 1 for s in statuses.values()), f"{odd} {opening}"))

    # The runner keeps what it asked and what status it wanted; the reason is the service's own.
    names = {"Arm again": "an identical Arm again returns the same generation",
             "Arm changed plan": "Arm of the same generation with a changed plan is refused and changes nothing",
             "Arm another generation": "Arm of another generation is refused and changes nothing",
             "Status unknown generation": "Status of an unknown generation is refused and changes nothing",
             "Release unknown generation": "Release of an unknown generation is refused and changes nothing"}
    for node in NODES:
        records = kept(f"refusals/original-{node}.json")
        for record in records:
            def asked(r=record):
                if r["want"] == 0:
                    good = (r["rc"] == 0 and json.loads(r["answer"]).get("generation") == generation
                            and r.get("before") == r.get("after"))
                    return good, f"status {r['rc']}: {r['answer'][:160]}"
                return refusal(r)
            check(f"original {node}: {names[record['call']]}", asked)

    def released(n):
        record = kept(f"released/{n}.json")
        last = record[-1]["view"]
        good = (last.get("worker") == "exited" and last.get("exit_code") == 0 and last.get("signal") is None
                and (last.get("status") or {}).get("phase") == "released" and last["status"]["gate"] == "removed")
        status = last.get("status") or {}
        return good, f"{last.get('worker')} {last.get('exit_code')} {status.get('phase')} {status.get('gate')}"
    for node in NODES:
        check(f"original {node}: released through the service, worker ended with 0, gate removed",
              lambda n=node: released(n), control=True)

    def fork_ready(n):
        polls = kept(f"fork/{n}-polls.json")
        def good(view):
            status = view.get("status") or {}
            return (view.get("worker") == "running" and view.get("ready") and status.get("phase") == "active"
                    and view.get("generation") == generation and status.get("address") == FORKS[n]
                    and view.get("restore_hook_seen"))
        running = [p for p in polls if good(p["view"])]
        return bool(running) and good(polls[-1]["view"]), (
            f"{len(running)} of {len(polls)} polls ready, "
            f"hook seen {polls[-1]['view'].get('restore_hook_seen')}")
    for node in NODES:
        check(f"fork {node}: worker running, this generation, its planned address, hook seen", lambda n=node: fork_ready(n))

    def advancing(n):
        polls = kept(f"fork/{n}-polls.json")
        good = lambda view: (view.get("worker") == "running" and (view.get("status") or {}).get("phase") == "active")
        sequences = [p["view"]["status"]["sequence"] for p in polls if good(p["view"])]
        return beating(sequences), f"sequences {sequences}"
    for node in NODES:
        check(f"fork {node}: the sequence advances over several polls", lambda n=node: advancing(n))

    fork_names = {"Release": "Release is refused and changes nothing",
                  "Arm of a new generation": "Arm of a new generation is refused and changes nothing"}
    for node in NODES:
        records = [r for r in kept(f"refusals/fork-{node}.json") if "rc" in r]
        for record in records:
            check(f"fork {node}: {fork_names[record['call']]}", lambda r=record: refusal(r))

        def undisturbed(n=node):
            advance = [r["advance"] for r in kept(f"refusals/fork-{n}.json") if "advance" in r]
            return bool(advance) and all(advance), f"messages went on after the refusals: {advance}"
        check(f"fork {node}: the translation goes on after the refusals", undisturbed)

    def same(which, node):
        """The process in the fork is the one the original had before the capture."""
        before, now = (inspected(*stage, node)[which] for stage in (("armed", "original"), ("inherited", "fork")))
        if not before.get("pid") or not now.get("pid"):
            raise Missing(f"{which} of fork {node}: {before.get('error')} {now.get('error')}")
        good = before.get("confirmed") and now.get("confirmed") and all(
            before[k] == now[k] for k in ("pid", "started", "exe", "argv"))
        return good, (f"pid {now.get('pid')}, started {now.get('started')}, "
                      f"confirmed {now.get('waited')} s after the fork's start")
    for node in NODES:
        check(f"fork {node}: same service process as before the capture", lambda n=node: same("service", n))
        check(f"fork {node}: same worker process as before the capture", lambda n=node: same("worker", n))

    def attached_before(n):
        return inspected("armed", "original", n)["attachments"]["value"]

    def attached_now(n):
        now = inspected("inherited", "fork", n)["attachments"]
        if "value" not in now:
            raise Missing(f"attachments of fork {n}: {now.get('error')}")
        was = attached_before(n)
        good = (was == now["value"] and sorted(now["value"]) == ["egress", "ingress"]
                and all(len(v) == 1 for v in now["value"].values()))
        return good, ", ".join(f"{d} {[(x['link_id'], x['prog_id']) for x in v]}" for d, v in now["value"].items())
    for node in NODES:
        check(f"fork {node}: same ingress and egress attachments as before the capture", lambda n=node: attached_now(n))

    def run_by_kernel(n):
        """Asked of the interface, not of a process: the same links, programs, load times and maps."""
        was, report = inspected("armed", "original", n)["kernel"], inspected("inherited", "fork", n)
        now, held = report["kernel"], report["attachments"]
        if not all("value" in seen for seen in (was, now, held)):
            raise Missing(f"attachments of {n}: {was.get('error')} {now.get('error')} {held.get('error')}")
        good = (was == now and all(len(now["value"][d]) == 1 for d in ("ingress", "egress")) and held_and_run(report))
        return good, ", ".join(f"{d} {[(x['link_id'], x['prog_id'], x['tag'], x['loaded']) for x in v]}"
                               for d, v in now["value"].items())
    for node in NODES:
        check(f"fork {node}: the kernel runs the same classifiers on eth0 as before the capture, the worker's own",
              lambda n=node: run_by_kernel(n))

    def healthy(n):
        report = inspected("inherited", "fork", n)
        status = report["status"]["value"]
        good = (report.get("stderr", {}).get("value", "") == "" and status["phase"] == "active" and status["ready"]
                and status["gate"] == "open" and status["error"] is None)
        return good, f"{status['phase']}, {status['gate']}, {status['error']}"
    for node in NODES:
        check(f"fork {node}: worker active, no error", lambda n=node: healthy(n))

    def counters(n, stage):
        status = inspected(stage, "fork", n)["status"]["value"]
        total, flows = status["counters"], status["flows"]
        gaps = [total[w] - sum(f[w] for f in flows) for w in ("rx", "tx")]
        good = (len(flows) == 1 and flows[0]["rx"] > 0 and flows[0]["tx"] > 0 and flows[0]["state"] == "inherited"
                and all(0 <= gap <= 50 for gap in gaps)
                and not any(total[k] for k in ("collisions", "errors", "unplanned", "malformed"))
                and bool(total["fresh"]) == (stage == "fresh"))
        return good, json.dumps(total)
    for node in NODES:
        check(f"fork {node}: the connection is translated both ways, no fault, nothing fresh yet",
              lambda n=node: counters(n, "inherited"))
        check(f"fork {node}: the fresh connection passed and was counted apart", lambda n=node: counters(n, "fresh"))


def judge_clean_up(root, check):
    state = json.loads((root / "state.json").read_text())
    check("originals resumed, released and talking", lambda: (state["originals_recovered"], ""))
    record = json.loads((root / "clean-up.json").read_text())
    inventory = record["inventory"]

    def milestone():
        """Milestone 0's own things, before and after, by what they are and not only by what is left."""
        before = json.loads((root / "before.json").read_text())
        after = json.loads((root / "after.json").read_text())
        report = {}
        for kind in ("machine", "disk", "network"):
            m0 = {item["id"] for item in before[kind]}
            one, two = ({item["id"]: item for item in side[kind]} for side in (before, after))
            m0_ids = m0 & set(one)
            changed = sorted(i for i in m0_ids if one[i] != two.get(i))
            if changed:
                report[kind] = changed
        return not report, json.dumps(report) if report else ""
    check("Milestone 0's machines, disks and networks are as before", milestone)
    check("nothing of this run is left", lambda: (
        not any(kind["left"] for kind in inventory.values()),
        ", ".join(f"{kind}: {v['left']}" for kind, v in inventory.items() if v["left"])))
    check("nothing that was there before is missing", lambda: (
        not any(kind["missing"] for kind in inventory.values()),
        ", ".join(f"{kind}: {v['missing']}" for kind, v in inventory.items() if v["missing"])))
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
        return 1
    os.environ["VIRTAX_API"] = "127.0.0.1"
    if not LAB:
        os.environ["VIRTAX_API_KEY"] = KEY.read_text().strip()
    if words[0] == "run":
        return experiment(*words[1:])
    run = Run(words[1], DIAGNOSE)
    if not (run.dir / "before.json").exists():
        print("nothing had been created")
        return 0
    run.save(start=time.time() - EXPERIMENT, stopped=run.state.get("stopped", "the runner was killed"))
    live_group.settle(run)
    return conclude(run, finish(run))  # no elapsed time: the time limit cannot be judged

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
