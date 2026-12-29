"""Runs inside the disposable guests of live_service.py, beside guest.py. Linux, stdlib and
iproute2 only. Finds the Virtax guest service and the worker child it started, and records what
the runner and the judge need of them.

Virtax 0.1.19 runs a guest service in its init's process namespace, and the machine's own command, which every `vx
machine exec` joins, in another (guest/init/src/spawn.rs). The command's /proc is mounted over the init's, so the init's
is still there underneath: see init_processes()."""
import ctypes
import hashlib
import json
import os
import socket
import struct
import sys
import time
from pathlib import Path

import tcp_proof  # noqa: F401  (guest.py imports it from beside)
from agent_probe import announce, bpf, checked, command, process
from guest import attachments

STATE = "/run/parallax-agent"
GENERATIONS = STATE + "/generations"
INSTALLED = "/virtax/services/parallax-agent/bin/parallax-agent"  # services.rs: FILES, Places::directory
CLONE_NEWNS, MS_REC, MS_PRIVATE, MNT_DETACH = 0x20000, 0x4000, 0x40000, 2
TCX = {"ingress": 46, "egress": 47}  # enum bpf_attach_type


def init_processes():
    """Show this process, and only this one, the init's /proc. In mounts of its own it takes away what lies over it: the
    /proc of this `vx machine exec`. Raises unless what appears is the /proc of an outer namespace: then nothing may be
    looked for, because a service that is only out of sight would be taken for one that is not there."""
    own, libc = os.getpid(), ctypes.CDLL(None, use_errno=True)
    mounts = [line for line in Path("/proc/self/mountinfo").read_text().splitlines() if line.split()[4] == "/proc"]
    namespace = os.readlink("/proc/self/ns/pid")

    def call(name, *arguments):
        if getattr(libc, name)(*arguments):
            error = ctypes.get_errno()
            raise OSError(error, f"{name}: {os.strerror(error)}")
    call("unshare", CLONE_NEWNS)
    call("mount", None, b"/", None, MS_REC | MS_PRIVATE, None)
    call("umount2", b"/proc", MNT_DETACH)
    try:
        status = dict(line.split(":\t", 1) for line in Path("/proc/self/status").read_text().splitlines())
    except FileNotFoundError:
        raise OSError(f"no other /proc lies under this one: {mounts}") from None
    seen = [int(pid) for pid in status["NSpid"].split()]  # this process, from that /proc's namespace inwards
    if len(seen) != 2 or seen[1] != own:
        raise OSError(f"the /proc underneath is not that of the namespace around this one: NSpid {seen}, pid {own}")
    return {"nspid": seen, "namespace": namespace, "init_namespace": os.readlink("/proc/1/ns/pid"), "init": process(1),
            "mounts": mounts}


def kernel_attachments():
    """What the kernel itself runs on eth0, asked of the interface and not of any process: BPF_PROG_QUERY, then each
    program's own record. An ID is never used twice in a kernel; load time and tag tell a program loaded again."""
    index, found = socket.if_nametoindex("eth0"), {}
    for direction, kind in TCX.items():
        programs, links = (ctypes.c_uint32 * 16)(), (ctypes.c_uint32 * 16)()
        bpf(16, struct.pack("=IIIIQIIQQQQ", index, kind, 0, 0, ctypes.addressof(programs), 16, 0, 0,
                            ctypes.addressof(links), 0, 0))
        found[direction] = [{"link_id": link, "prog_id": program, **program_record(program)}
                            for program, link in zip(programs, links) if program]
    return found


def program_record(program):
    maps, fd = (ctypes.c_uint32 * 16)(), bpf(13, struct.pack("=III", program, 0, 0))  # BPF_PROG_GET_FD_BY_ID
    try:
        info = ctypes.create_string_buffer(struct.pack("=II8sIIQQQIIQ16s", 0, 0, b"", 0, 0, 0, 0, 0, 0, 16,
                                                       ctypes.addressof(maps), b""), 80)
        bpf(15, struct.pack("=IIQ", fd, 80, ctypes.addressof(info)))  # BPF_OBJ_GET_INFO_BY_FD
    finally:
        os.close(fd)
    _, number, tag, _, _, _, _, loaded, _, count, _, name = struct.unpack("=II8sIIQQQIIQ16s", info.raw)
    if number != program:
        raise OSError(f"the kernel answered for program {number}, not {program}")
    return {"tag": tag.hex(), "loaded": loaded, "name": name.rstrip(b"\0").decode(), "maps": sorted(maps[:count])}


def installed(service):
    """The program as Virtax installed it, and whether the service runs that very file."""
    path = Path(INSTALLED)
    runs, file = os.stat(f"/proc/{service['pid']}/exe"), path.stat()
    return {"sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            "same_file": (runs.st_dev, runs.st_ino) == (file.st_dev, file.st_ino)}


def found(*words):
    """Pids whose arguments begin with `words`, read from /proc alone. The service's program and socket path are
    Virtax's to choose."""
    pids = []
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            argv = (entry / "cmdline").read_bytes().decode().rstrip("\0").split("\0")
        except OSError:
            continue  # a short-lived process
        if argv[1:len(words) + 1] == list(words):
            pids.append(int(entry.name))
    return sorted(pids)


def settled(pid, seconds=5):
    """As guest.confirmed(), for a process that was found by its arguments: the same program and
    the same arguments in two readings. Bounded; the last reading is kept when they never agree."""
    began, last = time.monotonic(), None
    while True:
        seen = checked(lambda: process(pid))
        value, waited = seen.get("value", {}), round(time.monotonic() - began, 3)
        if value.get("exe") and value == last:
            return {**value, "confirmed": True, "waited": waited}
        last = value
        if waited > seconds or value.get("state") in ("Z", "X", "x"):
            return {"pid": pid, **value, "confirmed": False, "waited": waited,
                    "error": seen.get("error", "the process was not the same in two readings")}
        time.sleep(0.01)


def parent(pid):
    return int((Path("/proc") / str(pid) / "stat").read_text().rsplit(")", 1)[1].split()[1])


def digest(pid):
    """SHA-256 of the program the process runs, read through /proc so that it is what runs."""
    return hashlib.sha256((Path("/proc") / str(pid) / "exe").read_bytes()).hexdigest()


def inspect(generation):
    report = {"t": time.time(), "view": checked(init_processes)}

    def one(*words):
        if "error" in report["view"]:
            return {"error": "out of sight: " + report["view"]["error"]}
        pids = checked(lambda: found(*words))
        if len(pids.get("value", ())) != 1:
            return {"error": f"{'several' if pids.get('value') else 'not found'}: {' '.join(words)} {pids}"}
        seen = checked(lambda: settled(pids["value"][0]))
        value = seen.get("value", seen)
        if value.get("pid"):
            value["namespace"] = checked(lambda: os.readlink(f"/proc/{value['pid']}/ns/pid"))
        return value

    def text(path):
        return checked(lambda: Path(path).read_text())

    def record(path):
        return checked(lambda: json.loads(Path(path).read_text()))

    directory = f"{GENERATIONS}/{generation}" if generation else None
    report["service"] = one("service", STATE)
    report["worker"] = one("service-group", directory) if directory else {"error": "no generation"}
    service, worker = (report[name] if report[name].get("pid") else None for name in ("service", "worker"))
    # Each on its own: a doubt about one must not cost the evidence of the other.
    report["service_sha256"] = checked(lambda: digest(service["pid"])) if service else {"error": "no service"}
    report["service_parent"] = checked(lambda: parent(service["pid"])) if service else {"error": "no service"}
    if worker and service:
        report["worker_parent"] = checked(lambda: {"pid": worker["pid"], "parent": parent(worker["pid"]),
                                                   "service": service["pid"]})
    else:
        report["worker_parent"] = {"error": "no worker or no service"}
    report["worker_sha256"] = checked(lambda: digest(worker["pid"])) if worker else {"error": "no worker"}
    report["installed"] = checked(lambda: installed(service)) if service else {"error": "no service"}
    report["attachments"] = checked(lambda: attachments(worker["pid"])) if worker else {"error": "no worker"}
    report["kernel"] = checked(kernel_attachments)
    if directory:
        report["status"] = record(directory + "/status.json")
        report["config"] = record(directory + "/config.json")
        report["stderr"] = text(directory + "/worker.stderr")
    for name in ("tcp", "tcp6"):
        report[name] = text(f"/proc/net/{name}")
    report["arp_announce"] = checked(announce)
    report["reserved_ports"] = text("/proc/sys/net/ipv4/ip_local_reserved_ports")
    ip = lambda *words: checked(lambda: command("ip", "-j", "-4", *words))
    report["addresses"] = ip("addr", "show")
    report["default_route"] = ip("route", "show", "default")
    report["neighbours"] = ip("neigh", "show", "nud", "all", "dev", "eth0")
    report["kernel_log"] = checked(lambda: command("dmesg"))
    return report


if __name__ == "__main__":
    mode, state, generation = sys.argv[1:4]
    if mode != "inspect" or state != STATE or len(sys.argv) != 4:
        sys.exit(f"usage: probe.py inspect {STATE} GENERATION")
    print(json.dumps(inspect(None if generation == "-" else generation)))
