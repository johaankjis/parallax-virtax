#!/usr/bin/env python3
"""A local stand-in for the few `vx` commands that live_group.py uses. No Virtax, cloud or root.

  stand_in.py serve WORK DIRECTORY     the "cluster"; WORK as for agent/tests/kernel/run.sh
  stand_in.py vx ...                   one command, sent to it; installed as `vx` by run.sh

Guests are emulated (QEMU without KVM) and really are paused, saved and started again from the
saved memory, so a fork inherits kernel, sockets and agent. The network is routed as Virtax's is:
/32 addresses, and a gateway that answers ARP only from a machine's assigned address.
Not modelled: disks, KVM, checksum offload, Virtax's own timing and its refusals.
LAB_FAULT breaks one thing: `capture` of b is refused, fork b gets another `address`, fork c's
gateway stays silent (`arp-c`), the first removal is refused (`remove-once`), every agent is another
program for 1.5 s after its launch (`late-exec`), or captures take LAB_CAPTURE seconds of the
guests' own time, before they are paused (`slow`).
"""
import base64
import ipaddress
import itertools
import json
import os
import secrets
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path

GATEWAY, GATEWAY_MAC = "10.64.0.1", bytes.fromhex("02000a400001")
FAULT = os.environ.get("LAB_FAULT", "")
M0 = ("mch_00000000000000000001", "mch_00000000000000000002")
VALUED = ("--name", "--tag", "--cpus", "--memory", "--net", "--known-as", "--egress", "--point", "--timeout",
          "--mode", "--input", "--output", "--grace", "--disks", "--range")
LATE = b"""import tcp_proof
_popen = subprocess.Popen
subprocess.Popen = lambda words, **options: _popen(
    ["sh", "-c", 'sleep 1.5; exec "$@"', "sh", *words] if words[1:2] == ["group"] else words, **options)
"""
raw = lambda address: ipaddress.IPv4Address(address).packed


class Refused(Exception):
    pass


def checksum(data):
    total = sum(struct.unpack(f">{len(data) // 2}H", data))
    while total >> 16:
        total = (total & 0xffff) + (total >> 16)
    return ~total & 0xffff


class Guest:
    """One QEMU process."""

    def __init__(self, lab, name, address, network, saved=None):
        self.lab, self.address, self.network = lab, address, network
        self.dir = lab.dir / name
        self.deaf = bool(saved) and FAULT == f"arp-{name[-1]}"
        self.dir.mkdir()
        self.wire = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        self.wire.bind(str(self.dir / "s"))
        path = lambda *parts: str(lab.work.joinpath("qemu", *parts))
        words = [path("usr/bin/qemu-system-x86_64"), "-L", path("usr/share/qemu"), "-L", path("usr/share/seabios"),
                 "-L", path("usr/lib/ipxe/qemu"), "-accel", "tcg", "-cpu", "max", "-smp", "1", "-m", "512",
                 "-display", "none", "-no-reboot", "-serial", f"file:{self.dir}/console", "-monitor", "none",
                 "-qmp", f"unix:{self.dir}/q,server=on,wait=off",
                 "-netdev", f"dgram,id=n,local.type=unix,local.path={self.dir}/g,remote.type=unix,remote.path={self.dir}/s",
                 "-device", f"virtio-net-pci,netdev=n,mac=02:00:{raw(address).hex(':')},romfile=",
                 "-device", "virtio-serial-pci", "-chardev", f"socket,id=c,path={self.dir}/c,server=on,wait=off",
                 "-device", "virtserialport,chardev=c,name=lab,nr=1",
                 "-kernel", str(lab.work / "kernel/boot/vmlinuz-virt"), "-initrd", str(lab.dir / "initrd"),
                 "-append", "console=ttyS0 quiet panic=-1"]
        if saved:
            words += ["-incoming", f"exec:cat {saved}"]
        with (self.dir / "qemu.log").open("wb") as log:
            self.process = subprocess.Popen(words, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        lab.processes.append(self.process)
        self.q = self.dial("q").makefile("rw")
        self.q.readline()
        self.qlock, self.lock, self.numbers, self.waiting = threading.Lock(), threading.Lock(), itertools.count(), {}
        self.qmp("qmp_capabilities")
        if saved:
            self.until("paused")  # as it was saved
            self.qmp("cont")
        self.until("running")
        self.port = self.dial("c")
        threading.Thread(target=self.answers, daemon=True).start()
        threading.Thread(target=self.packets, daemon=True).start()

    def dial(self, name):
        end = time.monotonic() + 20
        while True:
            sock = socket.socket(socket.AF_UNIX)
            try:
                sock.connect(str(self.dir / name))
                return sock
            except OSError:
                sock.close()
                if time.monotonic() > end or self.process.poll() is not None:
                    raise Refused(f"QEMU did not start: {(self.dir / 'qemu.log').read_text()[-300:]}") from None
                time.sleep(0.02)

    def qmp(self, command, **arguments):
        with self.qlock:
            self.q.write(json.dumps({"execute": command, "arguments": arguments}) + "\n")
            self.q.flush()
            while True:
                row = json.loads(self.q.readline())
                if "error" in row:
                    raise Refused(row["error"]["desc"])
                if "return" in row:
                    return row["return"]

    def until(self, status, seconds=60):
        end = time.monotonic() + seconds
        while self.qmp("query-status")["status"] != status:
            if time.monotonic() > end:
                raise Refused(f"the guest is not {status}")
            time.sleep(0.02)

    def save(self, path):
        self.qmp("migrate-set-parameters", **{"max-bandwidth": 2 ** 33})
        self.qmp("migrate", uri=f"exec:cat > {path}")
        while (state := self.qmp("query-migrate").get("status")) != "completed":
            if state in ("failed", "cancelled"):
                raise Refused("saving failed")
            time.sleep(0.05)

    def ask(self, what, *arguments, seconds=90):
        number, done = next(self.numbers), threading.Event()
        self.waiting[number] = entry = [done, None]
        with self.lock:
            self.port.sendall(json.dumps({"id": number, "do": what, "with": arguments}).encode() + b"\n")
        if not done.wait(seconds):
            return 124, b"", b"no answer from the guest"
        row = entry[1]
        return row["rc"], base64.b64decode(row["out"]), base64.b64decode(row["err"])

    def answers(self):
        with self.port.makefile("rb") as rows:
            for line in rows:
                row = json.loads(line)
                entry = self.waiting.pop(row["id"], None)
                if entry:
                    entry[1] = row
                    entry[0].set()

    def send(self, mac, body, kind=b"\x08\x00"):
        try:
            self.wire.sendto(mac + GATEWAY_MAC + kind + body, socket.MSG_DONTWAIT, str(self.dir / "g"))
        except OSError:
            pass  # a stopped or slow guest loses packets, as on a wire

    def packets(self):
        """The gateway's end of this guest's cable."""
        while True:
            try:
                frame = self.wire.recv(65536)
            except OSError:
                return
            mac, kind, body = frame[6:12], frame[12:14], frame[14:]
            if kind == b"\x08\x06" and body[6:8] == b"\0\1" and body[24:28] == raw(GATEWAY):
                if body[14:18] == raw(self.address) and not self.deaf:
                    self.send(mac, body[:6] + b"\0\2" + GATEWAY_MAC + body[24:28] + mac + body[14:18], kind)
            elif kind == b"\x08\x00" and body[12:16] == raw(self.address) and body[8] > 1:
                if body[16:20] == raw(GATEWAY):
                    self.resolve(mac, body)
                    continue
                for other in self.lab.guests():
                    if other.network == self.network and raw(other.address) == body[16:20]:
                        head = bytearray(body[:20])
                        head[8] -= 1
                        head[10:12] = b"\0\0"
                        head[10:12] = checksum(head).to_bytes(2, "big")
                        other.send(b"\x02\x00" + raw(other.address), bytes(head) + body[20:])

    def resolve(self, mac, body):
        """--known-as names of this guest's own network."""
        if body[9] != 17 or body[22:24] != b"\0\x35":
            return
        query = body[28:int.from_bytes(body[2:4], "big")]
        end, labels = 12, []
        while query[end]:
            labels.append(query[end + 1:end + 1 + query[end]].decode())
            end += 1 + query[end]
        question = query[12:end + 5]
        name, wanted = ".".join(labels), query[end + 1:end + 3]
        address = self.lab.named(self.network, name)
        given = address and wanted == b"\0\1"
        reply = query[:2] + (b"\x81\x80" if address else b"\x81\x83") + b"\0\1" + (b"\0\1" if given else b"\0\0") + bytes(4) + question
        if given:
            reply += b"\xc0\x0c\0\1\0\1\0\0\0\5\0\4" + raw(address)
        udp = body[22:24] + body[20:22] + struct.pack(">HH", 8 + len(reply), 0) + reply
        head = bytearray(struct.pack(">BBHHHBBH", 0x45, 0, 20 + len(udp), 0, 0, 64, 17, 0) + body[16:20] + body[12:16])
        head[10:12] = checksum(head).to_bytes(2, "big")
        self.send(mac, bytes(head) + udp)

    def end(self):
        self.process.kill()
        self.process.wait()
        self.wire.close()


class Lab:
    def __init__(self, work, directory):
        self.work, self.dir, self.lock = Path(work).resolve(), Path(directory).resolve(), threading.RLock()
        self.things = {"machine": {}, "disk": {}, "point": {}, "network": {}}
        self.running, self.hosts, self.faults, self.processes = {}, itertools.count(4), {FAULT}, []
        for number, name in enumerate(M0):
            self.things["machine"][name] = {"id": name, "name": f"m0-{number}", "phase": "running", "tags": [],
                                            "shape": {"cpus": 2, "memory": 2 ** 31, "devices": []}}
        subprocess.run([sys.executable, str(Path(__file__).with_name("image.py")), str(self.work), str(self.dir / "initrd")],
                       check=True)

    def guests(self):
        with self.lock:
            return list(self.running.values())

    def named(self, network, name):
        with self.lock:
            for machine in self.things["machine"].values():
                for net in machine["shape"]["devices"]:
                    if net.get("network") == network and name in net.get("names", ()):
                        return net["address"]
        return None

    def add(self, kind, options, **fields):
        identity = {"machine": "mch", "disk": "dsk", "point": "pnt", "network": "net"}[kind] + "_" + secrets.token_hex(10)
        item = {"id": identity, "name": options.get("--name", ""), "tags": [options["--tag"]] if "--tag" in options else [],
                **fields}
        with self.lock:
            self.things[kind][identity] = item
        return item

    def find(self, kind, identity):
        with self.lock:
            if identity not in self.things[kind]:
                raise Refused(f"no {kind} {identity}")
            return self.things[kind][identity]

    def once(self, fault):
        with self.lock:
            present = fault in self.faults
            self.faults.discard(fault)
            return present

    def do(self, words):
        """Returns (status, stdout, stderr)."""
        guest_words = []
        if "--" in words:
            guest_words = words[words.index("--") + 1:]
            words = words[:words.index("--")]
        plain, options, rest = [], {}, iter(words)
        for word in rest:
            if word in VALUED:
                options[word] = next(rest)
            elif word.startswith("--"):
                options[word] = True
            else:
                plain.append(word)
        kind, action, *plain = plain
        if (kind, action) == ("machine", "exec"):
            return self.guest(plain[0]).ask("execute", guest_words, float(options["--timeout"].rstrip("s")))
        if (kind, action) == ("machine", "fs"):
            what, machine, path = plain
            if what == "write":
                data = Path(options["--input"]).read_bytes()
                if FAULT == "late-exec" and path.endswith("guest.py"):
                    data = data.replace(b"import tcp_proof\n", LATE, 1)
                return self.guest(machine).ask("write", path, options.get("--mode", "644"), base64.b64encode(data).decode())
            code, data, error = self.guest(machine).ask("read", path)
            if code == 0 and "--output" in options:
                Path(options["--output"]).write_bytes(data)
                data = b""
            return code, data, error
        result = getattr(self, f"{kind}_{action}".replace("-", "_"), None)
        if result:
            answer = result(plain, options, guest_words)
        elif action == "list":
            with self.lock:
                answer = {kind + "s": list(self.things[kind].values())}
        elif action in ("get", "wait"):
            answer = self.find(kind, plain[0])
        elif action == "remove":
            self.find(kind, plain[0])
            with self.lock:
                if any(plain[0] in json.dumps(m) for m in self.things["machine"].values()):
                    raise Refused(f"{plain[0]} is in use")
                answer = self.things[kind].pop(plain[0])
        else:
            raise Refused(f"the stand-in has no: {kind} {action}")
        return 0, json.dumps(answer).encode() + b"\n", b""

    def guest(self, machine):
        if self.find("machine", machine)["phase"] != "running":
            raise Refused("the machine is not running")
        return self.running[machine]

    def cluster_version(self, *_):
        return {"build": "f4b34be023851dd2", "differing": [], "rules": 9}

    def node_get(self, *_):
        return {"name": "worker-0", "health": "alive", "membership": "serving", "placement": "included", "cpus": 4,
                "memoryTotal": 16765583360, "memoryInUse": 1262280704, "poolFree": 67578626048}

    def network_create(self, _, options, __):
        return self.add("network", options, range=options.get("--range"))

    def disk_from_image(self, _, options, __):
        return self.add("disk", options, ready=True)

    def disk_copy(self, plain, options, _):
        self.find("disk", plain[0])
        return self.add("disk", options, ready=True)

    def machine_create(self, plain, options, guest_words):
        self.find("disk", plain[0])
        network, _, address = options["--net"].removeprefix("eth0=").partition(":")
        self.find("network", network)
        point = self.find("point", options["--point"]) if "--point" in options else None
        if not point and guest_words != ["sleep", "infinity"]:
            raise Refused("this image's own command ends at once without a terminal")
        address = address or f"10.64.0.{next(self.hosts)}"
        if FAULT == "address" and point and address.endswith("12"):
            address = address[:-2] + "99"
        name = options["--known-as"].removeprefix("eth0=")
        net = {"name": "eth0", "kind": "net", "address": address, "network": network, "names": [name], "egress": "none"}
        machine = self.add("machine", options, phase="starting", shape={
            "cpus": 1, "memory": 512 * 2 ** 20, "devices": [{"name": "boot", "disk": plain[0]}, net]})
        guest = Guest(self, f"{machine['id'][-6:]}-{name[-1]}", address, network, point and self.dir / point["id"])
        with self.lock:
            self.running[machine["id"]] = guest
        code, _, error = guest.ask("network", address, name, seconds=120)
        if code:
            raise Refused(f"the guest's network was not set: {error.decode()}")
        machine["phase"] = "running"
        return machine

    def machine_pause(self, plain, *_):
        if FAULT == "slow":
            time.sleep(float(os.environ["LAB_CAPTURE"]))
        self.guest(plain[0]).qmp("stop")
        self.find("machine", plain[0])["phase"] = "paused"
        return {}

    def machine_resume(self, plain, *_):
        self.running[plain[0]].qmp("cont")
        self.running[plain[0]].until("running")
        self.find("machine", plain[0])["phase"] = "running"
        return {}

    def machine_capture(self, plain, options, _):
        machine = self.find("machine", plain[0])
        if FAULT == "capture" and machine["name"].endswith("b"):
            raise Refused("capture refused (LAB_FAULT)")
        disk = self.add("disk", {}, frozen=True)
        point = self.add("point", options, disks=[{"name": "boot", "disk": disk["id"]}], ready=True)
        self.running[plain[0]].save(self.dir / point["id"])
        return point

    def point_remove(self, plain, *_):
        point = self.find("point", plain[0])
        with self.lock:
            del self.things["point"][plain[0]]
            for disk in point["disks"]:
                self.things["disk"].pop(disk["disk"], None)
        (self.dir / plain[0]).unlink()
        return {}

    def machine_stop(self, plain, *_):
        machine = self.find("machine", plain[0])
        if plain[0] in M0:
            raise SystemExit("LAB: the runner tried to stop a Milestone 0 machine")
        with self.lock:
            guest = self.running.pop(plain[0], None)
        if guest:
            guest.end()
        machine["phase"] = "stopped"
        return {}

    def machine_remove(self, plain, *_):
        machine = self.find("machine", plain[0])
        if plain[0] in M0 or machine["phase"] != "stopped":
            raise Refused("only a stopped machine of the run may be removed")
        if self.once("remove-once"):
            raise Refused("busy (LAB_FAULT)")
        with self.lock:
            del self.things["machine"][plain[0]]
            for device in machine["shape"]["devices"]:
                self.things["disk"].pop(device.get("disk"), None)
        return {}

    def close(self):
        for process in self.processes:
            process.kill()

    def serve(self):
        listener = socket.socket(socket.AF_UNIX)
        listener.bind(str(self.dir / "vx.sock"))
        listener.listen(64)
        print("READY", flush=True)
        while True:
            threading.Thread(target=self.one, args=listener.accept()[:1], daemon=True).start()

    def one(self, connection):
        with connection, connection.makefile("rwb") as stream:
            try:
                code, out, error = self.do(json.loads(stream.readline()))
            except Refused as problem:
                code, out, error = 1, b"", str(problem).encode()
            except Exception as problem:  # noqa: BLE001
                code, out, error = 70, b"", f"LAB {problem!r}".encode()
            try:
                stream.write(json.dumps([code, base64.b64encode(out).decode(), base64.b64encode(error).decode()]).encode())
            except OSError:
                pass


def vx(words):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.connect(os.environ["PARALLAX_LAB"] + "/vx.sock")
        sock.sendall(json.dumps(words).encode() + b"\n")
        with sock.makefile("rb") as answer:
            code, out, error = json.loads(answer.read())
    sys.stdout.buffer.write(base64.b64decode(out))
    sys.stderr.buffer.write(base64.b64decode(error))
    return code


if __name__ == "__main__":
    if sys.argv[1] == "vx":
        sys.exit(vx(sys.argv[2:]))
    lab = Lab(*sys.argv[2:4])
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        lab.serve()
    finally:
        lab.close()
