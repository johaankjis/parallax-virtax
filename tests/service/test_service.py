"""python3 -m unittest discover -s tests/service

All offline. A fake `vx` is injected where the runner runs `vx`: it keeps a cluster, two guests,
the service in each and one TCP connection in memory, and answers with the evidence a run would
leave. Everything it makes is simulated, and is never a live result. No VM, QEMU, cloud or
127.0.0.1:7400 is touched.
"""
import contextlib
import copy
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
from pathlib import Path
from unittest import mock

sys.path[:0] = [str(Path(__file__).parent), str(Path(__file__).parents[1] / "group"),
                str(Path(__file__).parents[1] / "tcp")]
import live_group  # noqa: E402
import live_service  # noqa: E402
import tcp_proof  # noqa: E402

M0 = ("mch_00000000000000000001", "mch_00000000000000000002")
# Two SHA-256 digests, as an operator would approve them. They name nothing that exists.
IMAGE = "e799656bf5cbfd5bd56b71324e6e35daf53db6c101d2e224bf62e102f8b303ef"
BINARY = "aab2bfabdaab4649595e673b98b7b985811343d68708e9e1b3bee9bdd9fa2955"
GATEWAY, STATE, SERVICE = "10.64.0.1", "/run/parallax-agent", "parallax-agent"
OLD, NEW = {"a": "10.64.0.4", "b": "10.64.0.5"}, {"a": "10.70.32.11", "b": "10.70.32.12"}
CODE = {"invalid": 2, "missing": 3, "conflict": 4, "unavailable": 7}  # vx's exit status for a refusal's class
ROOT, CODE_DIR = live_service.ROOT, live_service.CODE
VALUED = ("--name", "--tag", "--cpus", "--memory", "--net", "--known-as", "--egress", "--point", "--timeout", "--mode",
          "--input", "--output", "--grace", "--disks", "--range")
NODE = {"node-a": "a", "node-b": "b"}


class Refused(Exception):
    pass


def raw(address):
    return bytes(map(int, address.split(".")))


def record(protocol, frame, outgoing, t):
    """One Linux cooked v2 capture record, as `tcpdump -i any` writes."""
    body = struct.pack(">HHIHBB8s", protocol, 0, 2, 1, 4 if outgoing else 0, 6, b"\x02\0\0\0\0\1") + frame
    return struct.pack("<IIII", int(t), round((t - int(t)) * 1e6), len(body), len(body)) + body


def capture(*records):
    return struct.pack("<IHHiIII", 0xA1B2C3D4, 2, 4, 0, 0, 65535, 276) + b"".join(records)


def segment(src, dst, sport, dport, seq, ack, flags, data=b""):
    head = struct.pack(">BBHHHBBH", 0x45, 0, 40 + len(data), 0, 0, 64, 6, 0) + raw(src) + raw(dst)
    return head + struct.pack(">HHIIBBHHH", sport, dport, seq, ack, 5 << 4, flags, 65535, 0, 0) + data


def arp(operation, sender, target):
    """A request asks for the gateway with no target hardware address; a reply names both."""
    return struct.pack(">HHBBH", 1, 0x0800, 6, 4, operation) + b"\x02\0\0\0\0\1" + raw(sender) + (
        b"\xff" * 6 if operation == 1 else b"\x02\0\0\0\0\2") + raw(target)


def line(row):
    return json.dumps(row, separators=(",", ":")) + "\n"


class Connection:
    """The one busy connection and what each branch's logs and captures show of it: a message every
    0.2 s. While an original's gate is closed its messages are answered only when the gate opens."""

    def __init__(self):
        self.port, self.session, self.name = 45678, "a" * 32, "b" * 32
        self.reconnect, self.late = False, False  # the faults: a new socket in the fork; recovery after 45 s
        self.held = 0  # messages answered when the gate closed
        self.started = self.armed = self.released = self.activated = self.fresh = None
        self.captured = None  # answered before the capture, sent by then, and when

    def nominal(self, number):
        return self.started + 0.2 * number

    def gated(self, number):
        """Sent while an original's gate was closed: answered, in order, when it opens."""
        return self.armed is not None and self.armed < self.nominal(number)

    def answered(self, branch, number):
        if branch == "original":
            if self.gated(number):
                return max(self.nominal(number), (self.released or float("inf")) + 0.001 * (number - self.held))
            return self.nominal(number)
        if self.captured["answered"] >= number:
            return self.nominal(number)
        if self.late:  # the fault: nothing of the fork is answered within 45 s of activation
            return self.activated + 46 + 0.2 * (number - self.captured["answered"])
        if self.captured["sent"] >= number:  # in flight at the capture: answered once the fork is active
            return self.activated + 0.3
        return max(self.nominal(number), self.activated + 0.3 + 0.2 * (number - self.captured["sent"]))

    def count(self, branch, now):
        number = 0
        while self.started is not None and self.answered(branch, number + 1) <= now:
            number += 1
        return number

    def messages(self, branch, now, challenges):
        """(request bytes, ack bytes, answer time, client challenge, server challenge) of messages
        1..n as this branch answers them by now."""
        found = []
        for number in range(1, self.count(branch, now) + 1):
            when = self.answered(branch, number)
            mine, theirs = (challenges(folder, when) for folder in ("ab1", "server"))
            found.append((tcp_proof.encode(tcp_proof.request_message(self.session, number, mine)),
                          tcp_proof.encode(tcp_proof.ack_message(self.name, self.session, number, mine, theirs)),
                          when, mine, theirs))
        return found

    def address_then(self, branch, nic, number=None):
        """The guest's address when a row was written: the original's before the capture."""
        if branch == "fork" and (number is None or number <= self.captured["answered"]):
            return OLD["a" if nic == NEW["a"] else "b"]
        return nic

    def client_log(self, branch, now, nic, challenges):
        identity = {"pid": 500, "start": 200, "fd": 3, "inode": 7001, "cookie": 777, "local": [OLD["a"], self.port],
                    "peer": [OLD["b"], 9000]}
        # The connection opened before the capture, from the original's address, in both branches.
        socket = {**identity, "state": 1, "retrans": 0, "nic": self.address_then(branch, nic)}
        rows = [{"event": "connect", "t": self.started, "session": self.session, "sock": {
            **socket, "acked": 0, "received": 0, "read": 0}}]
        sent = received = 0
        for number, (request, ack, when, mine, theirs) in enumerate(self.messages(branch, now, challenges), 1):
            socket = {**socket, "nic": self.address_then(branch, nic, number)}
            if self.reconnect and branch == "fork" and number == self.captured["answered"] + 3:
                identity.update(inode=7009, cookie=778)
                sent = received = 0
                rows.append({"event": "connect", "t": when - 0.01, "session": self.session,
                             "sock": {**socket, **identity, "acked": 0, "received": 0, "read": 0}})
            sent, received = sent + len(request), received + len(ack)
            rows.append({"event": "ack", "t": when, "connection": self.name, "session": self.session, "seq": number,
                         "client_challenge": mine, "server_challenge": theirs,
                         "sock": {**socket, **identity, "acked": received, "received": received, "read": received}})
        return "".join(line(row) for row in rows if row["t"] <= now)

    def server_log(self, branch, now, nic, challenges):
        identity = {"pid": 501, "start": 201, "fd": 4, "inode": 7002, "cookie": 779, "local": [OLD["b"], 9000],
                    "peer": [OLD["a"], self.port]}
        socket = {"state": 1, "retrans": 0, "nic": self.address_then(branch, nic)}
        rows = [{"event": "listen", "t": self.started - 0.1, "bind": "0.0.0.0", "port": 9000},
                {"event": "accept", "t": self.started, "connection": self.name,
                 "sock": {**identity, **socket, "acked": 0, "received": 0, "read": 0}}]
        sent = received = 0
        for number, (request, ack, when, mine, theirs) in enumerate(self.messages(branch, now, challenges), 1):
            sent, received = sent + len(ack), received + len(request)
            rows.append({"event": "receive", "t": when, "connection": self.name, "session": self.session, "seq": number,
                         "client_challenge": mine, "server_challenge": theirs, "sock": {
                             **identity, **socket, "nic": self.address_then(branch, nic, number),
                             "acked": sent, "received": received, "read": received}})
        if branch == "fork" and self.fresh is not None and self.fresh <= now:
            fresh = {"pid": 502, "start": 202, "fd": 5, "inode": 7012, "cookie": 780, "local": [NEW["b"], 9000],
                     "peer": [NEW["a"], 51234]}
            text = tcp_proof.encode(tcp_proof.request_message("fresh-session", 1, ""))
            rows.append({"event": "accept", "t": self.fresh, "connection": "fresh",
                         "sock": {**fresh, **socket, "acked": 0, "received": 0, "read": 0}})
            rows.append({"event": "receive", "t": self.fresh + 0.01, "connection": "fresh", "session": "fresh-session",
                         "seq": 1, "client_challenge": "", "server_challenge": "",
                         "sock": {**fresh, **socket, "acked": len(text), "received": len(text), "read": len(text)}})
        return "".join(line(row) for row in sorted(rows, key=lambda row: row["t"]) if row["t"] <= now)

    def probe(self):
        """The fresh connection's client log, as tcp_proof prints it for one message."""
        identity = {"pid": 503, "start": 203, "fd": 3, "inode": 7013, "cookie": 781, "local": [NEW["a"], 51234],
                    "peer": [NEW["b"], 9000], "state": 1, "retrans": 0, "nic": NEW["a"]}
        request = tcp_proof.encode(tcp_proof.request_message("fresh-session", 1, ""))
        ack = tcp_proof.encode(tcp_proof.ack_message("fresh", "fresh-session", 1, "", ""))
        return line({"event": "connect", "t": self.fresh, "session": "fresh-session",
                     "sock": {**identity, "acked": 0, "received": 0, "read": 0}}) + line(
            {"event": "ack", "t": self.fresh + 0.01, "connection": "fresh", "session": "fresh-session", "seq": 1,
             "client_challenge": "", "server_challenge": "",
             "sock": {**identity, "acked": len(request), "received": len(ack), "read": len(ack)}})

    def wire(self, branch, node, now, challenges):
        """The connection's packets as one guest's capture has them by now."""
        first, peer = 1000, 5000
        before = self.captured["answered"] if branch == "fork" else None  # what the fork inherited
        own = (OLD if branch == "original" else NEW)[node]
        records = []

        def add(t, src, dst, sport, dport, seq, ack, flags, data=b"", inherited=False):
            mine = (OLD if inherited else NEW if branch == "fork" else OLD)[node]
            records.append(record(0x0800, segment(src, dst, sport, dport, seq, ack, flags, data), src == mine, t))
        add(self.started - 0.02, OLD["a"], OLD["b"], self.port, 9000, first - 1, 0, 2, inherited=True)
        add(self.started - 0.01, OLD["b"], OLD["a"], 9000, self.port, peer - 1, first, 18, inherited=True)
        add(self.started, OLD["a"], OLD["b"], self.port, 9000, first, peer, 16, inherited=True)
        sent = received = 0
        for number, (request, ack, when, _, _) in enumerate(self.messages(branch, now, challenges), 1):
            client, server = (OLD if branch == "original" or number <= before else NEW).values()
            sent, received = sent + len(request), received + len(ack)
            old = branch == "original" or number <= before
            seq, acked = first + sent - len(request), peer + received - len(ack)
            add(when, client, server, self.port, 9000, seq, acked, 24, request, inherited=old)
            add(when + 0.002, server, client, 9000, self.port, acked, first + sent, 16, inherited=old)
            add(when + 0.004, server, client, 9000, self.port, acked, first + sent, 24, ack, inherited=old)
            add(when + 0.006, client, server, self.port, 9000, first + sent, peer + received, 16, inherited=old)
        if branch == "fork" and self.fresh is not None and self.fresh <= now:  # one fresh connection, by name
            request = tcp_proof.encode(tcp_proof.request_message("fresh-session", 1, ""))
            add(self.fresh - 0.01, NEW["a"], NEW["b"], 51234, 9000, 899, 0, 2)
            add(self.fresh, NEW["b"], NEW["a"], 9000, 51234, 4999, 900, 18)
            add(self.fresh + 0.005, NEW["a"], NEW["b"], 51234, 9000, 900, 5000, 24, request)
            add(self.fresh + 0.01, NEW["b"], NEW["a"], 9000, 51234, 5000, 901, 24, b"{}\n")
        return capture(*records)

    def arps(self, branch, node, now):
        """The gateway asked from the address the guest had when the connection began, and in a
        fork again from the new one after activation."""
        own = OLD[node]
        records = [record(0x0806, arp(1, own, GATEWAY), True, self.started - 0.5),
                   record(0x0806, arp(2, GATEWAY, own), False, self.started - 0.49)]
        if branch == "fork":
            records += [record(0x0806, arp(1, NEW[node], GATEWAY), True, self.activated + 0.2),
                        record(0x0806, arp(2, GATEWAY, NEW[node]), False, self.activated + 0.21)]
        return capture(*[r for r in records if struct.unpack_from("<I", r)[0] <= int(now)])


class Guest:
    """One guest: the service process Virtax's init started, the worker child it started for a
    generation, and the files the runner reads. Its answers follow agent/src/service.rs."""
    loaded, on_eth0 = 24645154360, ("ingress", "egress")  # as the kernel tells it, whatever the worker holds

    def __init__(self, fake, machine, address, name, parent=None):
        self.f, self.machine, self.address, self.name = fake, machine, address, name
        self.exe = "/virtax/services/parallax-agent/bin/parallax-agent"
        self.service = {"pid": 100 + len(fake.guests), "started": 1000 + len(fake.guests), "state": "S",
                        "exe": self.exe,
                        "argv": [self.exe, "service", STATE, live_service.SOCKET]}
        self.worker, self.links, self.generations = None, None, {}
        self.latest = self.owned = self.generation = None
        self.engine = {"machine": None, "restored": parent is not None, "hook": parent is not None}
        self.files, self.activated, self.old, self.exit, self.pending, self.ticks = {}, None, address, None, False, 0

    def confirmed(self, which):
        return {**getattr(self, which), "confirmed": True, "waited": 0.01}

    def status(self):
        """status.json of this guest's generation, as the worker last wrote it."""
        if self.generation is None:
            return None
        phase = self.generations[self.generation]["phase"]
        fork, live = self.engine["restored"], self.worker is not None and self.exit is None
        count = self.f.flow.count("fork", self.f.now) - self.f.flow.captured["answered"] if fork else 0
        # An active worker reports every second of its own time: here, every other call.
        since = self.ticks // 2 if fork and not self.pending else 0
        if fork and "sequence-still" in self.f.faults:
            since = 0  # the fault: a worker whose heartbeat stops
        return {"version": 1, "generation": self.generation, "self": self.name, "phase": phase,
                "ready": phase == "active", "gate": {"armed": "closed", "active": "open"}.get(phase, "removed"),
                "address": self.address if phase == "active" else self.old,
                "sequence": 1 if phase == "armed" or not live else 2 + since, "t": self.told(phase, live, since),
                "error": None,
                "flows": [{"peer": "node-b" if NODE[self.name] == "a" else "node-a",
                           "local_port": self.f.flow.port if NODE[self.name] == "a" else 9000,
                           "peer_port": 9000 if NODE[self.name] == "a" else self.f.flow.port,
                           "inode": 7001 if NODE[self.name] == "a" else 7002, "state": "inherited",
                           "rx": count, "tx": count}],
                "skipped": {"not_established": {}, "outside": 0, "other_local": 0},
                "counters": {"rx": count, "tx": count, "gated": self.f.gated(), "collisions": 0, "errors": 0,
                             "fresh": int(fork and self.f.flow.fresh is not None), "unplanned": 0, "malformed": 0}}

    def told(self, phase, live, since):
        if phase == "armed" or not live:
            return self.generations[self.generation]["t"]
        return self.activated + since

    def view(self, name):
        envelope = {"version": 1, "configured": self.engine["machine"] is not None,
                    "configured_machine": self.engine["machine"], "restore_hook_seen": self.engine["hook"],
                    "generation": name, "worker": "interrupted", "ready": False, "status": None, "exit_code": None,
                    "signal": None, "error": None}
        if name is None:
            return {**envelope, "worker": "idle"}
        if self.worker is None:  # a generation nobody holds any more
            return {**envelope, "status": copy.deepcopy(self.status())}
        live = self.owned == name and self.exit is None
        return {**envelope, "worker": "running" if live else "exited", "status": copy.deepcopy(self.status()),
                "ready": live and self.status()["phase"] == "active", "exit_code": None if live else self.exit}

    def call(self, method, data):
        if "never-configured" not in self.f.faults and self.engine["machine"] is None:
            self.engine["machine"] = self.machine  # Virtax's Configure, when the service starts
        refused = lambda code, reason: (CODE[code], b"", f"error: {reason}\n".encode())
        if method == "Arm":
            config, name = json.loads(data), None
            name = config["generation"]
            if name in self.generations:
                if self.generations[name]["config"] != data:
                    return refused("conflict", "generation already used with another plan")
                return 0, json.dumps(self.view(name)).encode() + b"\n", b""
            if "arm-refused" in self.f.faults:
                return refused("conflict", "another generation is running")
            if self.engine["machine"] is None:
                return refused("conflict", "waiting for Virtax Configure")
            mine = next(m for m in config["members"] if m["name"] == self.name)
            if self.engine["restored"] or self.address != mine["old"]:
                return refused("conflict", "Arm requires the original guest address")
            if self.worker is not None and self.exit is None:
                return refused("conflict", "another generation is running")
            self.generations[name] = {"config": data, "phase": "armed", "t": self.f.now}
            self.generation = self.latest = self.owned = name
            self.worker = {"pid": self.service["pid"] + 1, "started": self.service["started"] + 5, "state": "S",
                           "exe": self.exe, "argv": [self.exe, "service-group", f"{STATE}/generations/{name}"]}
            self.links = {"ingress": [{"link_id": 1, "prog_id": 8}], "egress": [{"link_id": 2, "prog_id": 9}]}
            return 0, json.dumps(self.view(name)).encode() + b"\n", b""
        request = json.loads(data)
        name = request.get("generation") or self.latest
        if name not in self.generations:
            if name is None:
                return 0, json.dumps(self.view(None)).encode() + b"\n", b""
            return refused("missing", "generation not found")
        if method == "Release":
            if (self.engine["restored"] or self.generations[name]["phase"] == "active") \
                    and "release-on-fork" not in self.f.faults:
                return refused("conflict", "Release is for originals only")
            if self.owned == name and self.exit is None:
                self.generations[name]["phase"] = "released"
                self.exit = 0
                self.f.flow.released = self.f.flow.released or self.f.now
        return 0, json.dumps(self.view(name)).encode() + b"\n", b""


class Fake:
    """Answers the runner's `vx` commands from a model of the cluster. Injected where the runner
    runs `vx`; one fault, or none, breaks one thing."""

    def __init__(self, faults=()):
        faults = faults.split() if isinstance(faults, str) else faults  # one name or several
        self.faults, self.calls, self.lock, self.guests = set(faults), [], threading.RLock(), {}
        self.paused, self.hook, self.now = set(), None, 1_800_000_000.0
        self.challenge, self.flow = {}, Connection()
        self.flow.reconnect, self.flow.late = "reconnect" in self.faults, "late-recovery" in self.faults
        self.things = {"network": {"net_m0": {"id": "net_m0", "name": "parallax-m0-net", "tags": []}},
                       "point": {}, "machine": {}, "disk": {}}
        for n, name in zip("ab", ("parallax-m0-original", "parallax-m0-fork")):
            self.things["disk"][f"dsk_m0{n}"] = {"id": f"dsk_m0{n}", "name": f"parallax-m0-boot-{n}", "tags": [],
                                                 "ready": True, "frozen": False}
            self.things["machine"][M0["ab".index(n)]] = {
                "id": M0["ab".index(n)], "name": name, "tags": [], "phase": "running",
                "shape": {"cpus": 2, "memory": 2 ** 31, "devices": [
                    {"name": "boot", "kind": "block", "disk": f"dsk_m0{n}"},
                    {"name": "eth0", "kind": "net", "address": f"10.64.0.{2 + 'ab'.index(n)}", "network": "net_m0",
                     "names": [], "egress": True}]},
                "inside": {"services": []}}

    def answer(self, words, data, timeout):
        """The one place the fake stands in for `vx`: what subprocess.run returns for it."""
        with self.lock:
            self.calls.append((words, timeout))
            try:
                code, out, error = self.do(words, data)
            except Refused as problem:
                code, out, error = 1, b"", f"error: {problem}\n".encode()
            return subprocess.CompletedProcess(["vx", *words], code, out, error)

    def do(self, words, data):
        guest_words = words[words.index("--") + 1:] if "--" in words else []
        words = words[:words.index("--")] if "--" in words else words
        plain, options, rest = [], {}, iter(words)
        for word in rest:
            if word in VALUED:
                options[word] = next(rest)
            elif word.startswith("--"):
                options[word] = True
            else:
                plain.append(word)
        kind, action, *plain = plain
        if (kind, action) == ("machine", "call"):
            return self.called(plain, data)
        if (kind, action) == ("machine", "exec"):
            return self.inside(self.guest(plain[0]), guest_words)
        if (kind, action) == ("machine", "fs"):
            return self.files(plain, options)
        method = getattr(self, f"{kind}_{action}".replace("-", "_"), None)
        if method:
            answer = method(plain, options)
        elif action == "list":
            answer = {kind + "s": list(self.things[kind].values())}
        elif action in ("get", "wait"):
            answer = self.find(kind, plain[0])
        else:
            raise Refused(f"the fake has no: {kind} {action}")
        return 0, json.dumps(answer).encode() + b"\n", b""

    def add(self, kind, options, **fields):
        self.made = getattr(self, "made", 0) + 1
        identity = {"machine": "mch", "disk": "dsk", "point": "pnt", "network": "net"}[kind] + f"_{self.made:018d}"
        item = {"id": identity, "name": options.get("--name", ""),
                "tags": [options["--tag"]] if "--tag" in options else [], "made": self.made, **fields}
        self.things[kind][identity] = item
        return item

    def find(self, kind, identity):
        if identity not in self.things[kind]:
            raise Refused(f"no {kind} {identity}")
        return self.things[kind][identity]

    def guest(self, identity):
        if identity in self.paused:
            raise Refused("the machine is paused")
        return self.guests[identity]

    def branch(self, guest):
        return "fork" if guest.engine["restored"] else "original"

    def challenges(self, guest):
        return lambda folder, when: self.challenge.get((self.branch(guest), folder), ("", 0))[0] \
            if self.challenge.get((self.branch(guest), folder), ("", 0))[1] < when else ""

    def gated(self):
        return sum(self.flow.gated(n) and self.flow.nominal(n) <= self.now for n in range(1, 400))

    # --- the cluster

    def cluster_version(self, *_):
        return {"build": "f4b34be023851dd2", "differing": []}

    def node_get(self, *_):
        return {"name": "worker-0", "health": "alive", "membership": "serving", "placement": "included", "cpus": 4,
                "memoryTotal": 16765579264, "memoryInUse": 1290268672, "poolFree": 67578626048}

    def guest_service_get(self, plain, _):
        if "service-unregistered" in self.faults:
            raise Refused("no such guest service")
        image = {"wrong-digest": f"registry.example.com/parallax/agent@sha256:{'0' * 64}",
                 "unpinned": "registry.example.com/parallax/agent:0.1.19"}.get(
            next(iter(self.faults), ""), f"registry.example.com/parallax/agent@sha256:{IMAGE}")
        return {"name": SERVICE, "image": image, "command": ["/bin/parallax-agent", "service", STATE],
                "hooks": ["after-start-from-point"], "keeps": None}

    def network_create(self, plain, options):
        return self.add("network", options, range=options.get("--range"))

    def network_remove(self, plain, *_):
        if "remove-refused" in self.faults:
            raise Refused("busy")
        del self.things["network"][plain[0]]

    def disk_from_image(self, plain, options):
        return self.add("disk", options, ready=True, frozen=False)

    def disk_copy(self, plain, options):
        self.find("disk", plain[0])
        return self.add("disk", options, ready=True, frozen=False)

    def disk_remove(self, plain, *_):
        self.things["disk"].pop(plain[0], None)

    def point_remove(self, plain, *_):
        for disk in self.find("point", plain[0])["disks"]:
            self.things["disk"].pop(disk["disk"], None)
        del self.things["point"][plain[0]]

    def machine_create(self, plain, options):
        disk = plain[0]
        network, _, address = options["--net"].removeprefix("eth0=").partition(":")
        self.find("disk", disk)
        self.find("network", network)
        point = self.find("point", options["--point"]) if "--point" in options else None
        if "--service" in options and point:  # cli/src/making.rs: not_from_point
            raise Refused("a machine made from a point takes what it runs from the point")
        if not point:
            address = address or f"10.64.0.{4 + len(self.things['machine']) - 2}"
        name = options["--known-as"].removeprefix("eth0=")
        machine = self.add("machine", options, phase="running", inside={"services": [{"service": SERVICE}]},
                           shape={"cpus": 1, "memory": 512 * 2 ** 20, "devices": [
                               {"name": "boot", "kind": "block", "disk": disk},
                               {"name": "eth0", "kind": "net", "address": address, "network": network,
                                "names": [name], "egress": False}]})
        if point:  # the fork: Virtax's init adopts the service the point's machine had
            source = self.guests[point["of"]]
            guest = Guest(self, machine["id"], address, name, parent=source)
            for field in ("service", "worker", "links", "generations", "latest", "owned", "generation", "old", "files"):
                setattr(guest, field, copy.deepcopy(getattr(source, field)))
            guest.generations[guest.generation]["phase"] = "armed"  # the first answer is still the original's
            guest.activated = self.flow.activated = self.now
            guest.pending = True
            self.break_fork(guest)
        else:
            guest = Guest(self, machine["id"], address, name)
        self.guests[machine["id"]] = guest
        if "m0-changed" in self.faults and point:
            self.things["machine"][M0[0]]["phase"] = "stopped"  # something outside the run touched it
        return machine

    def break_fork(self, guest):
        for fault in self.faults:
            if fault == "worker-replaced":
                guest.worker.update(pid=guest.worker["pid"] + 50, started=guest.worker["started"] + 50)
            elif fault == "service-restarted":
                guest.service.update(pid=guest.service["pid"] + 60, started=guest.service["started"] + 60)
            elif fault == "attachments-changed":
                guest.links["egress"][0]["link_id"] += 1
            elif fault == "program-reloaded":  # the worker's record cannot show it: same IDs, another load
                guest.loaded += 1
            elif fault == "detached":  # the interface no longer runs what the worker's record shows
                guest.on_eth0 = ("ingress",)
            elif fault == "fork-never-ready":
                guest.pending = False  # never leaves the original's status

    def machine_get(self, plain, *_):
        return self.find("machine", plain[0])

    def machine_pause(self, plain, *_):
        self.paused.add(plain[0])
        self.find("machine", plain[0])["phase"] = "paused"

    def machine_resume(self, plain, *_):
        self.paused.discard(plain[0])
        self.find("machine", plain[0])["phase"] = "running"

    def machine_capture(self, plain, options):
        if self.hook:
            self.hook()
        if "capture-fails" in self.faults and self.find("machine", plain[0])["name"].endswith("-b"):
            raise Refused("capture refused")
        answered = self.flow.count("original", self.now)
        self.flow.captured = {"answered": answered, "sent": answered + 1, "at": self.now}
        return self.add("point", options, of=plain[0], ready=True,
                        disks=[{"name": "boot", "disk": self.add("disk", {}, frozen=True)["id"]}])

    def machine_stop(self, plain, *_):
        self.find("machine", plain[0])["phase"] = "stopped"

    def machine_remove(self, plain, *_):
        machine = self.find("machine", plain[0])
        if machine["phase"] != "stopped":
            raise Refused("only a stopped machine may be removed")
        for device in machine["shape"]["devices"]:
            self.things["disk"].pop(device.get("disk"), None)
        del self.things["machine"][plain[0]]
        self.guests.pop(plain[0], None)

    # --- the guest service

    def called(self, plain, data):
        guest = self.guest(plain[0])
        self.now += 0.02  # a call takes a little time
        if guest.engine["restored"] and not guest.pending:
            guest.ticks += 1
        if "watchdog" in self.faults and self.flow.captured is not None and self.flow.released is None \
                and not guest.engine["restored"] and guest.worker is not None:
            guest.generations[guest.owned]["phase"] = "expired"  # nobody released it within 60 s
            guest.exit = 0
        if plain[1] != SERVICE:
            return CODE["missing"], b"", b"error: the machine has no such guest service\n"
        method = plain[2].rsplit("/", 1)[1]
        code, out, error = guest.call(method, data)
        if "refusal-accepted" in self.faults and code == CODE["conflict"] and "another plan" in error.decode():
            code, out, error = 0, json.dumps(guest.view(guest.latest)).encode() + b"\n", b""  # wrongly accepted
        if method == "Arm" and code == 0 and self.flow.armed is None:
            self.flow.armed, self.flow.held = self.now, self.flow.count("original", self.now)
        if guest.pending:  # activation follows the hook; the next answer shows it
            guest.generations[guest.generation]["phase"] = "active"
            guest.pending = False
        return code, out, error

    # --- inside a guest

    def files(self, plain, options):
        what, machine, path = plain
        if what == "write":
            self.guests[machine].files[path] = Path(options["--input"]).read_bytes()
            return 0, b"", b""
        guest, name = self.guest(machine), self.branch(self.guest(machine))
        nic = (OLD if name == "original" else NEW)
        if path.endswith((".log", ".log.err")) and self.flow.started is not None:
            return 0, b"", b""
        if self.flow.started is None and not path.startswith(STATE) and path not in guest.files:
            return 0, b"", b""  # nothing ran in this guest
        node = NODE[guest.name]
        challenges = self.challenges(guest)
        if path == f"{ROOT}/ab1/client.jsonl":
            out = self.flow.client_log(name, self.now, nic[node], challenges).encode()
        elif path == f"{ROOT}/server.jsonl":
            # Every guest runs the fixture's server; only b's accepts anything.
            out = self.flow.server_log(name, self.now, nic[node], challenges).encode() if node == "b" else (
                line({"event": "listen", "t": self.flow.started - 0.1, "bind": "0.0.0.0", "port": 9000})).encode()
        elif path == f"{ROOT}/wire.pcap":
            out = self.flow.wire(name, node, self.now, challenges)
        elif path == f"{ROOT}/arp.pcap":
            out = self.flow.arps(name, node, self.now)
        elif path.startswith(f"{STATE}/generations/"):
            generation, wanted = path.split("/")[4], path.split("/")[-1]
            if generation not in guest.generations:
                return 1, b"", b"no such file\n"
            out = {"status.json": lambda: json.dumps(guest.status()).encode(),
                   "config.json": lambda: guest.generations[generation]["config"],
                   "worker.stderr": lambda: b""}[wanted]()
        elif path in guest.files:
            out = guest.files[path]
        else:
            return 1, b"", b"no such file\n"
        if "--output" in options:
            Path(options["--output"]).write_bytes(out)
            return 0, b"", b""
        return 0, out, b""

    def inside(self, guest, words):
        """`vx machine exec ... -- words`, as the runner asks it of a guest."""
        self.now += 0.02  # a command in the guest takes a little time
        if words[:2] == ["python3", f"{CODE_DIR}/probe.py"] and words[2] == "inspect":
            return 0, json.dumps(self.report(guest, words[4])).encode() + b"\n", b""
        if words[:2] == ["python3", f"{CODE_DIR}/guest.py"]:
            return self.awaited(guest, words[2], float(words[3]), int(words[4]))
        if words[:2] == ["sh", "-c"]:
            return self.shell(guest, words[2])
        if words[:5] == ["python3", f"{CODE_DIR}/tcp_proof.py", "client", "node-b", "--count"] \
                and self.branch(guest) == "fork":
            self.now += 0.3  # traffic goes on while the fresh connection is made
            self.flow.fresh = self.now
            return 0, self.flow.probe().encode(), b""
        return 1, b"", b"the fake has no such command\n"

    def awaited(self, guest, what, seconds, count):
        """A wait inside the guest: the guest's clock goes on until the logs have enough."""
        branch, base = self.branch(guest), self.flow.count(self.branch(guest), self.now)
        challenges = self.challenges(guest)

        def seen():
            if what == "answered":  # the messages at the end of the log that carry both challenges
                answered = [bool(mine and theirs) for _, _, _, mine, theirs in
                            self.flow.messages(branch, self.now, challenges)]
                return (answered[::-1] + [False]).index(False)
            return self.flow.count(branch, self.now) - base
        end = self.now + seconds
        while seen() < count and self.now < end:
            self.now += 0.05
        said = json.dumps({f"{ROOT}/ab1": seen()}).encode() + b"\n"
        return (0 if seen() >= count else 1), said, b""

    def shell(self, guest, script):
        if "tcp_proof.py client" in script:
            self.flow.started = self.now
        for nonce, folder in re.findall(rf"echo ([0-9a-f]{{32}}) > {re.escape(ROOT)}/(\w+)/next", script):
            self.challenge[(self.branch(guest), folder)] = (nonce, self.now)
        return 0, b"", b""

    def report(self, guest, generation):
        """What probe.py records in this guest."""
        value = lambda x: {"value": x}
        fork, worker = guest.engine["restored"], guest.worker is not None
        if worker and fork and "attachments-missing" in self.faults:
            links = {"error": "lost"}
        elif worker:
            links = value(copy.deepcopy(guest.links))
        else:
            links = {"error": "no worker"}
        kernel = value({direction: [
            {**link, "tag": "41f32be49d05983f", "loaded": guest.loaded, "name": "translate", "maps": [3, 4, 5]}
            for link in (guest.links[direction] if worker and direction in guest.on_eth0 else ())]
            for direction in ("ingress", "egress")})
        if "out-of-sight" in self.faults:
            lost = {"error": "out of sight: no other /proc lies under this one"}
            return {"t": self.now, "view": {"error": "no other /proc lies under this one"}, "service": lost, "worker": lost,
                    "service_sha256": {"error": "no service"}, "kernel": kernel}
        return {"t": self.now, "view": value({"nspid": [300, 40]}), "kernel": kernel,
                "service": guest.confirmed("service"), "service_sha256": value(BINARY),
                "service_parent": value(guest.service["pid"] - 100),
                "worker": guest.confirmed("worker") if worker else {
                    "error": f"not found: service-group {STATE}/generations/{generation}"},
                "worker_parent": value({"pid": guest.worker["pid"], "parent": guest.service["pid"],
                                        "service": guest.service["pid"]}) if worker else {"error": "no worker"},
                "worker_sha256": value(BINARY) if worker else {"error": "no worker"}, "attachments": links,
                "status": value(copy.deepcopy(guest.status())) if guest.generation else {"error": "no status.json"},
                "config": value(json.loads(guest.generations[guest.generation]["config"])) if guest.generation else {
                    "error": "no config.json"},
                "stderr": value(""), "tcp": value(""), "tcp6": value(""),
                "arp_announce": value({"all": 0, "eth0": 2, "effective": 2 if fork else 0}),
                "reserved_ports": value(""), "addresses": value({"rc": 0, "stdout": "[]"}),
                "default_route": value({"rc": 0, "stdout": json.dumps([{"dst": "default", "gateway": GATEWAY}])}),
                "neighbours": value({"rc": 0, "stdout": json.dumps(
                    [{"dst": GATEWAY, "dev": "eth0", "lladdr": "02:00:00:00:00:01"}])}),
                "kernel_log": value({"rc": 0, "stdout": "", "stderr": ""})}


class Lab:
    """A fake `vx` where the runner runs `vx`, a place for its evidence, and no waiting on clocks."""

    def __init__(self, faults=(), evidence=None):
        self.fake = Fake(faults)
        self.evidence = evidence or tempfile.TemporaryDirectory()
        self.own = evidence is None
        self.real_run, self.real_sleep, self.said = subprocess.run, time.sleep, io.StringIO()

    def __enter__(self):
        def run(words, *args, **options):
            if words[0] != "vx":
                return self.real_run(words, *args, **options)
            data = options.get("input")
            data = b"" if data in (None, subprocess.DEVNULL) else data
            return self.fake.answer(words[1:], data, options.get("timeout"))
        self.patches = [mock.patch("subprocess.run", run), mock.patch("time.sleep", lambda seconds: self.real_sleep(0)),
                        mock.patch.object(live_service, "EVIDENCE", Path(self.evidence.name)),
                        mock.patch.object(live_service, "LAB", "/lab"),
                        mock.patch.object(live_service, "READY", 0.6), mock.patch.object(live_service, "SETTLE", 0.6),
                        mock.patch.object(live_service.shutil, "which", lambda name: sys.executable),
                        mock.patch("sys.stdout", self.said)]
        for patch in self.patches:
            patch.start()
        self.commit = self.real_run(["git", "rev-parse", "HEAD"], capture_output=True, text=True, check=True
                                    ).stdout.strip()
        return self

    def __exit__(self, *_):
        for patch in reversed(self.patches):
            patch.stop()
        if self.own:
            self.evidence.cleanup()

    def run(self):
        status = live_service.main(["run", self.commit, IMAGE, BINARY, live_service.runner_digest()[0]])
        return status, next(iter(Path(self.evidence.name).iterdir())), self.fake


MADE = []


def run(faults=()):
    """One whole simulated run through main(): (exit status, evidence directory, the fake). The
    evidence stays until the test's end."""
    evidence = tempfile.TemporaryDirectory()
    MADE.append(evidence)
    with Lab(faults, evidence) as lab:
        return lab.run()


class Case(unittest.TestCase):
    def tearDown(self):
        for evidence in MADE:
            evidence.cleanup()  # simulated evidence never outlives its test
        MADE.clear()


def judged(directory):
    with contextlib.redirect_stdout(io.StringIO()):
        verdict = live_service.judge(directory)
    checks = json.loads((Path(directory) / "verdict.json").read_text())["checks"]
    return verdict, {c["check"]: c["result"] for group in checks.values() for c in group if c["result"] != "PASS"}


def state_of(directory):
    return json.loads((Path(directory) / "state.json").read_text())


class GoodRun(Case):
    def test_without_a_fault_every_section_passes_and_nothing_is_left(self):
        status, directory, fake = run()
        verdict, bad = judged(directory)
        self.assertEqual((status, verdict, bad), (0, {"MAIN": "PASS", "SERVICE": "PASS", "CLEAN-UP": "PASS"}, {}), bad)
        state = state_of(directory)
        self.assertEqual(state["goal"], {"original": True, "fork": True})
        self.assertTrue(state["originals_recovered"] and state["elapsed"] <= live_service.LIMIT)
        self.assertTrue({"services-ready", "all-armed", "refusals-proved", "originals-released", "forks-ready",
                         "fresh-recorded"} <= set(state["times"]))
        self.assertEqual(sorted(fake.things["machine"]), sorted(M0))  # only what carried the tag is gone
        self.assertEqual(sorted(fake.things["disk"]), ["dsk_m0a", "dsk_m0b"])
        self.assertFalse(fake.paused or fake.guests)

    def test_every_vx_call_has_a_timeout_and_none_is_longer_than_its_stage_allows(self):
        _, _, fake = run()
        self.assertGreater(len(fake.calls), 100)
        self.assertTrue(all(isinstance(timeout, (int, float)) and 0 < timeout <= 125 for _, timeout in fake.calls))

    def test_the_forks_need_no_service_flag_and_the_hook_is_seen(self):
        _, directory, fake = run()
        created = [words for words, _ in fake.calls if words[:2] == ["machine", "create"]]
        self.assertEqual(sum("--service" in words for words in created), 2)
        self.assertTrue(all("--point" not in words for words in created if "--service" in words))
        self.assertNotIn("--service", [word for words in created if "--point" in words for word in words])
        for node in "ab":
            polls = json.loads((Path(directory) / f"service/fork/{node}-polls.json").read_text())
            self.assertTrue(all(p["view"]["ready"] and p["view"]["restore_hook_seen"] for p in polls[-3:]))
            self.assertEqual(polls[0]["view"]["status"]["phase"], "armed")  # before activation

    def test_the_judge_is_repeatable(self):
        _, directory, _ = run()
        self.assertEqual(judged(directory)[0], judged(directory)[0])


class Faults(Case):
    """One fault at a time, each of which must keep the run from passing."""

    def stopped(self, fault, fragment, status=1):
        result = run(fault)
        code, directory, fake = result
        self.assertEqual(code, status, state_of(directory)["stopped"])
        self.assertIn(fragment, state_of(directory)["stopped"])
        self.assertEqual(sorted(fake.things["machine"]), sorted(M0))  # cleaned up all the same
        return directory, fake

    def test_the_service_is_not_registered(self):
        directory, fake = self.stopped("service-unregistered",
                                      "preflight: the guest service parallax-agent is registered")
        self.assertFalse(fake.guests)  # nothing was created

    def test_a_wrong_digest_or_an_unpinned_image_stops_before_anything_is_created(self):
        for fault in ("wrong-digest", "unpinned"):
            with self.subTest(fault=fault):
                directory, fake = self.stopped(fault, "preflight: its image is pinned to the approved manifest digest")
                self.assertFalse(fake.guests)

    def test_a_service_that_is_never_configured_is_not_armed(self):
        directory, fake = self.stopped("never-configured", "the service is not configured and idle")
        self.assertFalse(fake.paused or any(g.worker for g in fake.guests.values()))

    def test_processes_out_of_sight_stop_the_run_before_any_arm_and_never_pass(self):
        status, directory, fake = run("out-of-sight")
        self.assertEqual(status, 1)
        self.assertIn("out of sight", state_of(directory)["stopped"])
        self.assertFalse([call for call in fake.calls if any(str(word).endswith("/Arm") for word in call)])
        self.assertEqual(sorted(fake.things["machine"]), sorted(M0))
        self.assertNotEqual(judged(directory)[0]["SERVICE"], "PASS")

    def test_an_arm_that_is_refused_ends_the_run_before_any_capture(self):
        directory, fake = self.stopped("arm-refused", "status 4")
        self.assertEqual(fake.things["point"], {})
        self.assertTrue(state_of(directory)["originals_recovered"])

    def test_a_refusal_that_is_wrongly_accepted_is_not_passed_over(self):
        directory, fake = self.stopped("refusal-accepted", "ended with status 0, not 4")
        self.assertEqual(fake.things["point"], {})  # nothing was captured of an unknown state

    def test_one_capture_failing_resumes_and_releases_every_original(self):
        directory, fake = self.stopped("capture-fails", "capture refused")
        self.assertFalse(fake.paused)  # both were resumed, whatever became of the capture
        self.assertTrue(state_of(directory)["originals_recovered"])
        self.assertTrue(all(g.exit == 0 for g in fake.guests.values()))
        self.assertFalse(any(g.engine["restored"] for g in fake.guests.values()))  # the capture was discarded
        verdict, bad = judged(directory)
        self.assertEqual(verdict["MAIN"], "INCONCLUSIVE")

    def test_a_watchdog_that_expired_before_release_makes_the_capture_discarded(self):
        directory, fake = self.stopped("watchdog", "a gate had opened by itself")
        self.assertFalse(any(g.engine["restored"] for g in fake.guests.values()))
        verdict, bad = judged(directory)
        self.assertIn("released through the service", " ".join(bad))

    def test_a_fork_that_is_never_ready_does_not_count(self):
        directory, fake = self.stopped("fork-never-ready", "is not active with an advancing sequence")
        verdict, bad = judged(directory)
        self.assertEqual(verdict["SERVICE"], "FAIL")  # shown not ready within the bound: a failure, not a doubt
        self.assertIn("fork a: worker running, this generation, its planned address, hook seen", bad)
        self.assertIn("fork a: the sequence advances over several polls", bad)

    def test_a_sequence_that_stands_still_does_not_count(self):
        self.stopped("sequence-still", "advancing sequence")

    def test_the_originals_are_recovered_after_every_fault_of_the_fork(self):
        for fault in ("late-recovery", "reconnect", "worker-replaced", "service-restarted", "attachments-missing",
                      "attachments-changed", "release-on-fork"):
            with self.subTest(fault=fault):
                status, directory, fake = run(fault)
                self.assertEqual(status, 1, fault)
                self.assertTrue(state_of(directory)["originals_recovered"], fault)
                self.assertEqual(sorted(fake.things["machine"]), sorted(M0))

    def test_a_signal_during_the_capture_stops_the_experiment_and_the_originals_are_resumed(self):
        evidence = tempfile.TemporaryDirectory()
        MADE.append(evidence)
        with Lab(evidence=evidence) as lab:
            lab.fake.hook = lambda: os.kill(os.getpid(), signal.SIGTERM)  # as Ctrl-C or TERM would
            status, directory, fake = lab.run()
        self.assertIn("signal 15", state_of(directory)["stopped"])
        self.assertEqual((status, fake.paused), (1, set()))
        self.assertTrue(state_of(directory)["originals_recovered"])

    def test_a_removal_that_is_refused_gives_exit_status_2(self):
        status, directory, fake = run("remove-refused")
        clean = json.loads((Path(directory) / "clean-up.json").read_text())
        self.assertEqual(status, 2)
        self.assertTrue(clean["inventory"]["network"]["left"] and not clean["clean"])

    def test_a_milestone_0_item_that_changed_is_reported(self):
        status, directory, fake = run("m0-changed")
        verdict, bad = judged(directory)
        self.assertEqual(status, 2)
        self.assertEqual(verdict["CLEAN-UP"], "FAIL")
        self.assertEqual(bad["Milestone 0's machines, disks and networks are as before"], "FAIL")


class Judged(Case):
    """What the judge sees in a run that went through with something wrong in a fork."""

    def verdict(self, fault):
        status, directory, fake = run(fault)
        self.assertEqual(status, 1, fault)
        self.assertEqual(sorted(fake.things["machine"]), sorted(M0))
        return judged(directory)

    def test_release_accepted_on_a_fork_is_a_failure(self):
        verdict, bad = self.verdict("release-on-fork")
        self.assertEqual(verdict["SERVICE"], "FAIL")
        self.assertEqual(bad["fork a: Release is refused and changes nothing"], "FAIL")
        self.assertEqual(bad["fork b: Release is refused and changes nothing"], "FAIL")

    def test_a_replaced_worker_is_a_failure(self):
        verdict, bad = self.verdict("worker-replaced")
        self.assertEqual(verdict["SERVICE"], "FAIL")
        self.assertEqual(bad["fork a: same worker process as before the capture"], "FAIL")
        self.assertNotIn("fork a: same service process as before the capture", bad)

    def test_a_restarted_service_is_a_failure(self):
        verdict, bad = self.verdict("service-restarted")
        self.assertEqual(bad["fork b: same service process as before the capture"], "FAIL")
        self.assertNotIn("fork b: same worker process as before the capture", bad)

    def test_missing_attachments_are_inconclusive_and_changed_ones_are_a_failure(self):
        verdict, bad = self.verdict("attachments-missing")
        self.assertEqual(verdict["SERVICE"], "INCONCLUSIVE")
        self.assertEqual(bad["fork a: same ingress and egress attachments as before the capture"], "INCONCLUSIVE")
        self.assertNotIn("fork a: same worker process as before the capture", bad)  # judged apart
        verdict, bad = self.verdict("attachments-changed")
        self.assertEqual(verdict["SERVICE"], "FAIL")
        self.assertEqual(bad["fork a: same ingress and egress attachments as before the capture"], "FAIL")

    def test_the_kernels_own_answer_is_judged_beside_the_workers(self):
        kernel = "fork a: the kernel runs the same classifiers on eth0 as before the capture, the worker's own"
        held = "fork a: same ingress and egress attachments as before the capture"
        for fault in ("program-reloaded", "detached"):
            with self.subTest(fault):
                verdict, bad = self.verdict(fault)
                self.assertEqual(verdict["SERVICE"], "FAIL")
                self.assertEqual(bad[kernel], "FAIL")
                self.assertNotIn(held, bad)  # judged apart

    def test_a_late_recovery_is_a_failure(self):
        verdict, bad = self.verdict("late-recovery")
        self.assertEqual(verdict["MAIN"], "FAIL")
        self.assertEqual(bad["ab1: first message within 45 s of activation"], "FAIL")

    def test_a_reconnected_socket_is_a_failure(self):
        verdict, bad = self.verdict("reconnect")
        self.assertEqual(verdict["MAIN"], "FAIL")
        self.assertEqual(bad["ab1: one socket, no message missing, own challenges, fresh connection by name"], "FAIL")


class AtWork(Case):
    def test_no_vx_call_is_started_after_the_deadline_or_a_signal_but_the_originals_are(self):
        with Lab() as lab:
            lab.fake.guests["mch_x"] = Guest(lab.fake, "mch_x", OLD["a"], "node-a")
            Path(lab.evidence.name, "run").mkdir()
            run_ = live_service.Run(Path(lab.evidence.name, "run"), -1)  # past deadline
            for words in ({"always": False}, {}, {"seconds": 5}):
                with self.assertRaises(live_group.Stop):
                    run_.call("mch_x", "Status", {}, **words)
            with self.assertRaises(live_group.Stop):
                run_.vx("machine", "list")
            run_.interrupted = "signal 15"
            with self.assertRaises(live_group.Stop):
                run_.call("mch_x", "Status", {})
            run_.call("mch_x", "Status", {}, always=True)  # releasing may never be prevented
        self.assertEqual([words for words, _ in lab.fake.calls], [
            ["machine", "call", "mch_x", SERVICE, "/parallax.agent.v1.Agent/Status"]])

    def test_the_digest_covers_every_file_the_run_depends_on(self):
        listed = {line.split("  ", 1)[1] for line in live_service.runner_digest()[1].splitlines()}
        self.assertEqual(listed, {"service/live_service.py", "service/probe.py", "group/guest.py",
                                   "group/live_group.py",
                                   "group/plan.py", "tcp/agent_probe.py", "tcp/arp.py", "tcp/check_agent.py",
                                   "tcp/packets.py", "tcp/tcp_proof.py", "tcp/translate.py"})
        self.assertEqual(len(live_service.runner_digest()[0]), 64)

    def test_what_moves_while_traffic_flows_is_not_part_of_a_refusals_before_and_after(self):
        view = {"generation": "g", "worker": "running",
                "status": {"phase": "armed", "sequence": 3, "t": 5, "counters": {},
                                                                   "flows": [{"peer": "node-b", "rx": 4, "tx": 5}]}}
        later = copy.deepcopy(view)
        later["status"].update(sequence=9, t=8)
        later["status"]["flows"][0].update(rx=40, tx=50)
        self.assertEqual(live_service.steady(view), live_service.steady(later))
        later["status"]["phase"] = "released"
        self.assertNotEqual(live_service.steady(view), live_service.steady(later))

    def test_recover_after_a_killed_runner_ends_cleanly(self):
        status, directory, fake = run()
        self.assertEqual(status, 0)
        with Lab() as lab:
            status = live_service.main(["recover", directory])
        self.assertEqual(status, 0, lab.said.getvalue()[-600:])


class Tampering(Case):
    """Copies of one complete good simulated run, each damaged in one way."""

    @classmethod
    def setUpClass(cls):
        cls.good = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.good.cleanup)
        with Lab() as lab:  # the complete run every copy below is damaged from
            status, directory, fake = lab.run()
            shutil.copytree(directory, Path(cls.good.name) / "run")
        assert (status, judged(Path(cls.good.name) / "run")[1]) == (0, {}), "the simulated good run must pass"

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(dir=Path(self.good.name))) / "run"
        shutil.copytree(Path(self.good.name) / "run", self.root)

    def test_untouched(self):
        self.assertEqual(judged(self.root), ({"MAIN": "PASS", "SERVICE": "PASS", "CLEAN-UP": "PASS"}, {}))

    def edit(self, name, change):
        path = self.root / name
        path.write_text(change(path.read_text()))

    def edit_json(self, name, change):
        value = json.loads((self.root / name).read_text())
        change(value)
        (self.root / name).write_text(json.dumps(value))

    def expect(self, section, result, *names):
        verdict, bad = judged(self.root)
        self.assertEqual(verdict[section], result, bad)
        for fragment in names:
            self.assertTrue(any(fragment in check for check in bad), (fragment, bad))

    def test_a_refusal_that_changed_the_state(self):
        self.edit_json("service/refusals/original-b.json",
                       lambda r: r[1]["after"]["guest"].update(worker=None))
        self.expect("SERVICE", "FAIL", "original b: Arm of the same generation with a changed plan")

    def test_a_refusal_with_another_status(self):
        self.edit_json("service/refusals/original-a.json", lambda r: r[3].update(rc=0))
        self.expect("SERVICE", "FAIL", "original a: Status of an unknown generation is refused and changes nothing")

    def test_a_fork_whose_hook_was_not_seen(self):
        self.edit_json("service/fork/a-polls.json",
                       lambda polls: [p["view"].update(restore_hook_seen=False) for p in polls])
        self.expect("SERVICE", "FAIL", "fork a: worker running, this generation, its planned address, hook seen")

    def test_each_forks_arp_is_judged_by_its_own_clock(self):
        seen = []

        def verdict(requests, gateway, activated, new, known):
            seen.append((new, activated))
            return "PASS", ""
        self.edit_json("service/fork/a-polls.json",
                       lambda polls: [p["view"]["status"].update(t=p["view"]["status"]["t"] + 1000) for p in polls])
        times = {node: next(p["view"]["status"]["t"] for p in json.loads(
            (self.root / f"service/fork/{node}-polls.json").read_text())
            if p["view"]["status"]["phase"] == "active") for node in ("a", "b")}
        with mock.patch.object(live_service, "arp_verdict", verdict):
            judged(self.root)
        self.assertEqual(dict(seen), {NEW[node]: times[node] for node in times})
        self.assertGreater(times["a"], times["b"] + 900)

    def test_an_original_that_was_not_released_cleanly(self):
        self.edit_json("service/released/b.json", lambda polls: polls[-1]["view"].update(exit_code=1))
        self.expect("SERVICE", "INCONCLUSIVE", "original b: released through the service")

    def test_a_service_that_ran_another_binary(self):
        self.edit_json("inspect/ready/original-a.json", lambda r: r["service_sha256"].update(value="0" * 64))
        self.expect("SERVICE", "FAIL", "original a: the service runs the approved binary")

    def test_a_worker_that_is_not_the_services_child(self):
        self.edit_json("inspect/armed/original-b.json", lambda r: r["worker_parent"]["value"].update(parent=1))
        self.expect("SERVICE", "FAIL", "original b: both processes confirmed")

    def test_a_worker_that_ran_another_binary(self):
        self.edit_json("inspect/armed/original-a.json", lambda r: r["worker_sha256"].update(value="0" * 64))
        self.expect("SERVICE", "FAIL", "original a: both processes confirmed")

    def test_a_link_on_eth0_that_the_worker_does_not_hold(self):
        def another(report):
            report["kernel"]["value"]["ingress"].append({**report["kernel"]["value"]["ingress"][0], "link_id": 99})
        self.edit_json("inspect/armed/original-a.json", another)
        self.edit_json("inspect/inherited/fork-a.json", another)
        self.expect("SERVICE", "FAIL", "original a: both processes confirmed", "fork a: the kernel runs the same")

    def test_evidence_of_a_process_or_attachment_that_is_missing_is_never_a_pass(self):
        for stage, key, check in (
                ("armed/original-a", "service", "same service process"),
                ("inherited/fork-a", "service", "same service process"),
                ("inherited/fork-a", "worker", "same worker process"),
                ("armed/original-a", "kernel", "the kernel runs the same"),
                ("inherited/fork-a", "kernel", "the kernel runs the same"),
                ("inherited/fork-a", "attachments", "same ingress and egress")):
            with self.subTest(stage=stage, key=key):
                saved = (self.root / f"inspect/{stage}.json").read_bytes()
                self.edit_json(f"inspect/{stage}.json", lambda r: r.update({key: {"error": "out of sight"}}))
                verdict, bad = judged(self.root)
                self.assertNotEqual(verdict["SERVICE"], "PASS")
                self.assertEqual(next(v for name, v in bad.items() if name.startswith(f"fork a: {check}")), "INCONCLUSIVE")
                (self.root / f"inspect/{stage}.json").write_bytes(saved)

    def test_nothing_fresh_was_counted(self):
        self.edit_json("inspect/fresh/fork-b.json", lambda r: r["status"]["value"]["counters"].update(fresh=0))
        self.expect("SERVICE", "FAIL", "fork b: the fresh connection passed and was counted apart")

    def test_a_classifier_error(self):
        self.edit_json("inspect/inherited/fork-a.json", lambda r: r["status"]["value"]["counters"].update(errors=1))
        self.expect("SERVICE", "FAIL", "fork a: the connection is translated both ways")

    def test_an_untranslated_packet(self):
        for when in ("after", "final"):
            path = self.root / f"raw/fork/{when}/a-wire.pcap"
            data, at = bytearray(path.read_bytes()), 24
            while at + 16 <= len(data):
                size = struct.unpack_from("<I", data, at + 8)[0]
                ip = at + 16 + 20
                if (size > 90 and struct.unpack_from(">H", data, ip + 20)[0] == 45678
                        and data[ip + 12:ip + 14] == bytes([10, 70])):
                    data[ip + 12:ip + 16] = raw(OLD["a"])
                at += 16 + size
            path.write_bytes(data)
        self.expect("MAIN", "FAIL", "no packet of a fork carries an original's address", "all translated")

    def test_a_reset_on_the_inherited_connection(self):
        def reset(data, at):
            while at + 16 <= len(data):
                size = struct.unpack_from("<I", data, at + 8)[0]
                if size > 90 and data[at + 16 + 20 + 33] & 24:
                    data[at + 16 + 20 + 33] = 4
                    return
                at += 16 + size
        for when in ("after", "final"):
            path = self.root / f"raw/fork/{when}/a-wire.pcap"
            data = bytearray(path.read_bytes())
            reset(data, 24)
            path.write_bytes(data)
        self.expect("MAIN", "FAIL", "ab1: bytes continue on the wire", "no later handshake, close or reset")

    def test_a_missing_message(self):
        for when in ("after", "final"):
            self.edit(f"raw/fork/{when}/ab1-client.jsonl", lambda text: "".join(
                part for part in text.splitlines(True) if '"seq":30,' not in part))
        self.expect("MAIN", "FAIL", "ab1: one socket")

    def test_no_log_of_the_fresh_connection_is_not_evidence_of_anything(self):
        for text in ("", json.dumps({"event": "listen"}) + "\n"):
            self.edit("probes/ab1.jsonl", lambda old, text=text: text)
            self.expect("MAIN", "INCONCLUSIVE", "ab1: one socket")

    def test_missing_evidence_is_never_a_pass(self):
        for name in ("raw/fork/after/a-arp.pcap", "raw/fork/final/b-server.jsonl", "inspect/fresh/fork-a.json",
                     "probes/ab1.jsonl", "challenges.json", "service/refusals/fork-a.json", "service/released/a.json",
                     "service/fork/b-polls.json", "inspect/armed/original-b.json", "clean-up.json", "after.json",
                     "service/ready/original-a.json"):
            with self.subTest(name=name):
                saved = (self.root / name).read_bytes()
                (self.root / name).unlink()
                verdict, _ = judged(self.root)
                self.assertNotEqual(set(verdict.values()), {"PASS"}, name)
                self.assertIn("INCONCLUSIVE", verdict.values())
                (self.root / name).write_bytes(saved)

    def test_a_goal_that_was_not_reached(self):
        self.edit_json("state.json", lambda s: s["goal"].update(fork=False))
        self.expect("MAIN", "FAIL", "40 challenged messages")

    def test_a_milestone_0_item_that_changed_is_reported(self):
        self.edit_json("after.json", lambda a: next(
            m for m in a["machine"] if m["id"] == M0[1]).update(phase="stopped"))
        self.expect("CLEAN-UP", "FAIL", "Milestone 0's machines, disks and networks are as before")

    def test_something_left_behind(self):
        self.edit_json("clean-up.json", lambda c: c["inventory"]["network"].update(left=["net_x"]))
        self.expect("CLEAN-UP", "FAIL", "nothing of this run is left")

    def test_the_originals_did_not_talk_again(self):
        self.edit_json("state.json", lambda s: s.update(originals_recovered=False))
        self.expect("CLEAN-UP", "FAIL", "originals resumed, released and talking")


class Probe(unittest.TestCase):
    """probe.py itself, on this machine: the fake's reports must have the shape of its own."""

    def test_a_found_process_has_the_shape_the_runner_reads(self):
        import probe
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, "service").write_text("import time; time.sleep(60)")
            child = subprocess.Popen(["parallax-agent", "service", probe.STATE, "socket"], executable=sys.executable,
                                     cwd=directory)
            try:
                with mock.patch.object(probe, "found", lambda *words: [child.pid] if words[0] == "service" else []), \
                        mock.patch.object(probe, "init_processes", lambda: {}):  # this process keeps its /proc
                    report = probe.inspect("generation")
            finally:
                child.kill()
                child.wait()
        self.assertTrue(report["service"]["confirmed"])
        self.assertEqual(report["service"]["argv"][1:3], live_service.COMMAND[1:])
        self.assertEqual(len(report["service_sha256"]["value"]), 64)
        self.assertIn("not found", report["worker"]["error"])
        self.assertLessEqual({"pid", "started", "exe", "argv", "confirmed"}, set(report["service"]))


    def test_a_service_out_of_sight_is_told_from_one_that_is_not_there(self):
        import probe

        def hidden():
            raise OSError("no other /proc lies under this one")
        with mock.patch.object(probe, "init_processes", hidden), mock.patch.object(probe, "found") as found:
            report = probe.inspect(None)
        found.assert_not_called()
        self.assertIn("out of sight", report["service"]["error"])
        with mock.patch.object(probe, "init_processes", lambda: {}), mock.patch.object(probe, "found", lambda *_: [1, 2]):
            self.assertIn("several", probe.inspect(None)["service"]["error"])  # never the first of two


class Gate(unittest.TestCase):
    def test_no_capture_begins_when_the_gates_have_been_closed_too_long(self):
        run = mock.Mock(state={"times": {"arming": time.time() - live_service.HELD - 1}})
        with self.assertRaisesRegex(live_service.Stop, "too near the watchdog"):
            live_service.capture(run)
        run.vx.assert_not_called()


if __name__ == "__main__":
    unittest.main()
