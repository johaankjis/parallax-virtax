"""Runs as root inside a disposable local VM; see run.sh. Never run it on a real host.

Two network namespaces stand for the two guests. A stand-in for the Virtax worker forwards between
them and applies its rule (worker/ebpf/src/arp.rs): answer ARP only from the assigned address.
A restore is modelled in place, in the order guest init uses: link down, new hardware address,
old address removed, new one added, link up, routes. Only the address change is modelled here;
capture and fork are not.
"""
import json
import os
import select
import shutil
import socket
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path

CODE = Path("/work")
sys.path.insert(0, str(CODE))
GATEWAY = "10.64.0.1"
OLD = {"client": "10.64.0.4", "server": "10.64.0.5"}
NEW = {"client": "10.70.2.11", "server": "10.70.2.12"}


def run(*argv, **options):
    return subprocess.run([str(a) for a in argv], check=True, text=True, **options)


def inside(role, *argv, **options):
    return run("ip", "netns", "exec", role, *argv, **options)


def start(role, out, *argv):
    return subprocess.Popen(["ip", "netns", "exec", role, *map(str, argv)], stdout=out.open("wb"),
                            stderr=out.with_name(out.name + ".err").open("wb"))


def mac(address):
    return b"\x02\x00" + socket.inet_aton(address)


class Worker(threading.Thread):
    def __init__(self, addresses=OLD):
        super().__init__(daemon=True)
        self.assigned, self.arp, self.dropped, self.done = dict(addresses), [], 0, False
        self.taps = {}
        for role in addresses:
            tap = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(3))
            tap.bind(("tap-" + role, 0))
            self.taps[role] = tap

    def run(self):
        roles = {tap: role for role, tap in self.taps.items()}
        while not self.done:
            for tap in select.select(list(roles), [], [], 0.2)[0]:
                frame, origin = tap.recvfrom(65535)
                if origin[2] != socket.PACKET_OUTGOING:
                    self.handle(roles[tap], frame)

    def handle(self, role, frame):
        own = self.assigned[role]
        if frame[12:14] == b"\x08\x06" and frame[20:22] == b"\0\1":
            sender, asked = socket.inet_ntoa(frame[28:32]), frame[38:42]
            answered = sender == own and frame[22:28] == frame[6:12] == mac(own)
            self.arp.append({"role": role, "sender": sender, "answered": answered})
            if answered:
                self.taps[role].send(mac(own) + mac(GATEWAY) + frame[12:20] + b"\0\2"
                                     + mac(GATEWAY) + asked + mac(own) + socket.inet_aton(own))
        elif frame[12:14] == b"\x08\x00":
            source, target = (socket.inet_ntoa(frame[at:at + 4]) for at in (26, 30))
            peer = next((r for r, a in self.assigned.items() if a == target), None)
            if source != own or peer is None:
                self.dropped += 1
                return
            self.taps[peer].send(mac(target) + mac(GATEWAY) + frame[12:])


def namespace(role, first):
    run("ip", "netns", "add", role)
    run("ip", "link", "add", "tap-" + role, "type", "veth", "peer", "name", "eth0", "netns", role)
    # The stand-in forwards bytes, so no checksum may be left to a card.
    inside(role, "ethtool", "-K", "eth0", "tx", "off", stdout=subprocess.DEVNULL)
    inside(role, "ip", "link", "set", "lo", "up")
    inside(role, "ip", "link", "set", "eth0", "address", mac(first).hex(":"))
    run("ip", "link", "set", "tap-" + role, "up")
    address(role, first)


def address(role, new, old=None):
    if old:
        inside(role, "ip", "link", "set", "eth0", "down")
        inside(role, "ip", "link", "set", "eth0", "address", mac(new).hex(":"))
        inside(role, "ip", "addr", "del", old + "/32", "dev", "eth0")
    inside(role, "ip", "addr", "add", new + "/32", "dev", "eth0")
    inside(role, "ip", "link", "set", "eth0", "up")
    inside(role, "ip", "route", "add", GATEWAY, "dev", "eth0", "scope", "link")
    inside(role, "ip", "route", "add", "default", "via", GATEWAY, "dev", "eth0", "onlink")


def rows(path):
    text = path.read_text() if path.exists() else ""
    return [json.loads(line) for line in text[:text.rfind("\n") + 1].splitlines() if line.startswith("{")]


def wait(seconds, test):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if test():
            return True
        time.sleep(0.02)
    return False


def trial(label, agent, patience, override=False):
    root = Path("/run") / label
    guests = {role: root / "guest" / role for role in OLD}
    for directory in guests.values():
        (directory / "control").mkdir(parents=True)
    (root / "fork").mkdir()
    for role in OLD:
        namespace(role, OLD[role])
    worker = Worker()
    worker.start()
    children = []

    def spawn(role, name, *argv):
        children.append(start(role, guests[role] / name, *argv))

    def inspect(stage):
        for role in OLD:
            out = root / "diagnostics" / stage / role
            out.mkdir(parents=True)
            text = inside(role, "python3", CODE / "agent_probe.py", "inspect", guests[role],
                          stdout=subprocess.PIPE).stdout
            (out / "state.json").write_text(text)

    for role, directory in guests.items():
        for name, expression in (("wire.pcap", ("tcp", "port", "9000")), ("arp.pcap", ("arp",))):
            spawn(role, name + ".log", "tcpdump", "-i", "any", "--immediate-mode", "-n", "-U",
                  "-w", directory / name, *expression)
    time.sleep(2)
    spawn("server", "server.jsonl", "python3", CODE / "tcp_proof.py", "server",
          "--control", guests["server"] / "control")
    time.sleep(1)
    spawn("client", "client.jsonl", "python3", CODE / "tcp_proof.py", "client", OLD["server"],
          "--control", guests["client"] / "control")
    log = guests["client"] / "client.jsonl"
    acks = lambda: [r for r in rows(log) if r["event"] == "ack"]
    assert wait(20, lambda: len(acks()) >= 10), "no baseline"
    port = rows(log)[0]["sock"]["local"][1]
    hold = guests["client"] / "control" / "hold"
    hold.touch()
    assert wait(5, lambda: rows(log)[-1]["event"] == "hold"), "no barrier"
    for role, peer, ports, name in (("client", "server", (port, 9000), "plan.json"),
                                    ("server", "client", (9000, port), "plan-server.json")):
        plan = dict(self_old=OLD[role], self_new=NEW[role], self_port=ports[0],
                    peer_old=OLD[peer], peer_new=NEW[peer], peer_port=ports[1])
        for path in (root / name, guests[role] / "plan.json"):
            path.write_text(json.dumps(plan))
        spawn(role, "supervisor.log", "python3", CODE / "agent_probe.py", "launch", guests[role], agent)
    event = lambda role, name: any(r["event"] == name for r in rows(guests[role] / "translate.log"))
    assert wait(20, lambda: all(event(r, "armed") for r in OLD)), "not armed"
    inspect("armed")
    before = acks()[-1]
    worker.arp.clear()

    def finish(result):
        for role in OLD:
            for pid in inside_pids(role):
                os.kill(pid, 9)
        worker.done = True
        worker.join()
        for child in children:
            child.wait()
        for role in OLD:
            run("ip", "netns", "del", role)
            subprocess.run(["ip", "link", "del", "tap-" + role], capture_output=True)
        return result

    if override:  # the larger global value wins, so the agent must refuse to activate
        for role in OLD:
            inside(role, "sh", "-c", "echo 3 > /proc/sys/net/ipv4/conf/all/arp_announce")
    for role in OLD:
        worker.assigned[role] = NEW[role]
        address(role, NEW[role], OLD[role])
    if override:
        failed = lambda role: [r for r in rows(guests[role] / "agent.stderr") if r["event"] == "failed"]
        assert wait(20, lambda: all(failed(r) for r in OLD)), "no failure reported"
        inspect("restored")
        hold.unlink()
        time.sleep(5)
        states = {r: json.loads((root / "diagnostics" / "restored" / r / "state.json").read_text()) for r in OLD}
        return finish({
            "agent": label, "reported": {r: failed(r) for r in OLD},
            "activated": any(event(r, "translated") for r in OLD),
            "gate_mode": {r: s["kernel"]["value"]["maps"]["mode"]["value"] for r, s in states.items()},
            "old_address_on_lo": {r: OLD[r] in s["addresses"]["value"]["stdout"] for r, s in states.items()},
            "messages_after_release": acks()[-1]["seq"] - before["seq"]})
    assert wait(20, lambda: all(event(r, "translated") for r in OLD)), "not active"
    inspect("restored")
    hold.unlink()
    released = time.monotonic()
    resumed = wait(patience, lambda: acks()[-1]["seq"] >= before["seq"] + 20)
    result = {"agent": label, "resumed_before_fresh": resumed, "waited_s": round(time.monotonic() - released, 2)}
    result["arp_before_fresh"] = {f"{a['role']} from {a['sender']} answered={a['answered']}": 0 for a in worker.arp}
    for a in list(worker.arp):
        result["arp_before_fresh"][f"{a['role']} from {a['sender']} answered={a['answered']}"] += 1
    inspect("inherited")
    with (root / "fork" / "probe.jsonl").open("wb") as out:
        inside("client", "python3", CODE / "tcp_proof.py", "client", NEW["server"], "--count", "1", stdout=out)
    result["fresh_connection"] = any(r["event"] == "ack" for r in rows(root / "fork" / "probe.jsonl"))
    result["resumed_after_fresh"] = wait(10, lambda: acks()[-1]["seq"] >= before["seq"] + 20)
    every = acks()  # read once; the client is still writing
    numbers = [r["seq"] for r in every]
    after = [r for r in every if r["seq"] > before["seq"]]
    result["same_socket"] = bool(after) and {r["sock"]["inode"] for r in after} == {before["sock"]["inode"]}
    result["messages_contiguous"] = numbers == list(range(1, len(numbers) + 1))
    result["messages"] = {"before": before["seq"], "last": numbers[-1]}
    inspect("final")
    for role, directory in guests.items():
        shutil.copy(directory / "translate.log", root / f"translate-{role}.log")
        shutil.copy(directory / "arp.pcap", root / f"arp-{role}.pcap")
        shutil.copy(directory / "wire.pcap", root / f"wire-final-{role}.pcap")
        (root / f"arp-contrast-{role}.json").write_text(inside(
            role, "python3", CODE / "agent_probe.py", "arp-contrast", directory, stdout=subprocess.PIPE).stdout)
    for stage in ("armed", "restored", "inherited", "final"):
        health = subprocess.run(["python3", str(CODE / "check_agent.py"), str(root), stage], text=True, capture_output=True)
        failed = {r: {n: c for n, c in checks.items() if not c["ok"]} for r, checks in json.loads(health.stdout).items()}
        result["health_" + stage] = "ok" if health.returncode == 0 else failed
    verdict = subprocess.run(["python3", str(CODE / "arp.py"), str(root)], text=True, capture_output=True)
    result["arp_verdict"] = {"rc": verdict.returncode, **json.loads(verdict.stdout or "{}")}
    result["stats"] = {r: [e for e in rows(root / f"translate-{r}.log") if e["event"] == "stats"][-1] for r in OLD}
    return finish(result)


def inside_pids(role):
    text = run("ip", "netns", "pids", role, stdout=subprocess.PIPE).stdout
    return [int(pid) for pid in text.split()]


if __name__ == "__main__":
    assert os.getpid() < 1000 and Path("/parallax-disposable-vm").exists(), "only inside run.sh's VM"
    for name, binary, override in (("before", "agent-before", False), ("after", "agent-after", False),
                                   ("override", "agent-after", True)):
        if (CODE / binary).exists():
            print("RESULT " + json.dumps(trial(name, CODE / binary, 45, override)), flush=True)
