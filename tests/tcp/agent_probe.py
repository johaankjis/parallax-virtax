"""Guest-side Phase 2A diagnostics for Linux x86-64. Stdlib and iproute2 only."""
import ctypes
import json
import os
from pathlib import Path
import platform
import socket
import struct
import subprocess
import sys
import time


def write_json(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value) + "\n")
    temporary.replace(path)


def process(pid, proc=Path("/proc")):
    directory = proc / str(pid)
    # /proc/PID/stat has a parenthesized comm that can contain spaces and parentheses.
    fields = (directory / "stat").read_text().rsplit(")", 1)[1].split()
    state, started = fields[0], int(fields[19])
    return {"pid": pid, "started": started, "state": state,
            "exe": None if state in ("Z", "X", "x") else os.readlink(directory / "exe"),
            "argv": (directory / "cmdline").read_bytes().decode().rstrip("\0").split("\0")}


def same_process(expected, actual):
    return actual["state"] not in ("Z", "X", "x") and all(
        expected[key] == actual[key] for key in ("pid", "started", "exe", "argv")
    )


def launch(directory, binary):
    plan = directory / "plan.json"
    with (directory / "translate.log").open("wb") as out, (directory / "agent.stderr").open("wb") as err:
        child = subprocess.Popen([str(binary), str(plan)], stdout=out, stderr=err)
        try:
            write_json(directory / "agent-process.json", process(child.pid))
        except OSError as error:
            write_json(directory / "agent-process.json", {"pid": child.pid, "error": str(error)})
        # wait() records a negative return code for a signal. The supervisor is captured too.
        write_json(directory / "agent-exit.json", {"returncode": child.wait()})


def bpf(command, attr):
    if platform.machine() != "x86_64":
        raise OSError("BPF readback is implemented for x86-64")
    syscall = ctypes.CDLL(None, use_errno=True).syscall
    data = ctypes.create_string_buffer(attr, len(attr))
    result = syscall(321, command, ctypes.byref(data), len(attr))
    if result < 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))
    return result


def map_values(map_id, size, entries):
    # Linux bpf_attr for BPF_MAP_GET_FD_BY_ID (read-only) and BPF_MAP_LOOKUP_ELEM.
    fd = bpf(14, struct.pack("=III", map_id, 0, 8))
    try:
        values = []
        for index in range(entries):
            key, value = ctypes.c_uint32(index), ctypes.create_string_buffer(size)
            bpf(1, struct.pack("=IIQQQ", fd, 0, ctypes.addressof(key), ctypes.addressof(value), 0))
            values.append(value.raw)
        return values
    finally:
        os.close(fd)


def checked(action):
    try:
        return {"value": action()}
    except (OSError, ValueError, KeyError, IndexError, subprocess.SubprocessError) as error:
        return {"error": str(error)}


def read_fdinfo(directory):
    rows = []
    for path in sorted((directory / "fdinfo").iterdir()):
        try:
            raw = path.read_text()
        except FileNotFoundError:
            continue  # A transient FD closed during enumeration.
        fields = dict(line.split(":\t", 1) for line in raw.splitlines() if ":\t" in line)
        if any(k in fields for k in ("map_id", "prog_id", "link_id")):
            rows.append({"fd": path.name, **fields})
    return rows


def decode_maps(rows, read=map_values):
    layouts = {"plan": (20, 1), "mode": (4, 1), "stats": (8, 5)}
    maps = [row for row in rows if row.get("map_type") == "2"]
    result = {}
    for name, (size, entries) in layouts.items():
        ids = {int(row["map_id"]) for row in maps
               if (int(row["value_size"]), int(row["max_entries"])) == (size, entries)
               and int(row["key_size"]) == 4}
        if len(ids) != 1:
            result[name] = {"error": f"expected one array map, found IDs {sorted(ids)}"}
            continue
        map_id = ids.pop()
        values = checked(lambda: [v.hex() if name == "plan" else int.from_bytes(v, sys.byteorder)
                                 for v in read(map_id, size, entries)])
        result[name] = {"id": map_id, **values}
    return result


def kernel_state(pid, ifindex, proc=Path("/proc")):
    rows = read_fdinfo(proc / str(pid))
    program_ids = sorted({int(row["prog_id"]) for row in rows
                          if "prog_id" in row and "link_id" not in row})
    attachments = {}
    for direction in ("ingress", "egress"):
        attachments[direction] = [
            {"link_id": int(row["link_id"]), "prog_id": int(row["prog_id"]),
             "ifindex": int(row["ifindex"])}
            for row in rows if row.get("link_type") == "tcx"
            and row.get("attach_type", "").endswith(f"({direction})")
            and row.get("ifindex") == str(ifindex) and "prog_id" in row
        ]
    return {"ifindex": ifindex, "fdinfo": rows, "program_ids": program_ids,
            "attachments": attachments, "maps": decode_maps(rows)}


def command(*argv):
    run = subprocess.run(argv, text=True, capture_output=True, timeout=3)
    return {"rc": run.returncode, "stdout": run.stdout, "stderr": run.stderr}


def announce(conf=Path("/proc/sys/net/ipv4/conf")):
    values = {name: int((conf / name / "arp_announce").read_text()) for name in ("all", "eth0")}
    return {**values, "effective": max(values.values())}  # as in the kernel


def arp_contrast(directory, seconds=1.0):
    """Ask for the gateway once from each address. Run last: a reply could mend a stalled flow."""
    plan = json.loads((directory / "plan.json").read_text())
    gateway = json.loads(command("ip", "-j", "-4", "route", "show", "default")["stdout"])[0]["gateway"]
    result = {"gateway": gateway}
    for name in ("self_old", "self_new"):
        with socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(0x0806)) as raw:
            raw.bind(("eth0", 0x0806))
            mac, wanted = raw.getsockname()[4], socket.inet_aton(gateway)
            raw.send(b"\xff" * 6 + mac + struct.pack("!HHHBBH", 0x0806, 1, 0x0800, 6, 4, 1)
                     + mac + socket.inet_aton(plan[name]) + bytes(6) + wanted)
            answered, end = False, time.monotonic() + seconds
            while not answered and (left := end - time.monotonic()) > 0:
                raw.settimeout(left)
                try:
                    frame = raw.recv(64)
                except socket.timeout:
                    break
                answered = frame[20:22] == b"\0\2" and frame[28:32] == wanted
            result[name] = {"sender": plan[name], "answered": answered}
    return result


def events(text):
    rows = []
    lines = text.splitlines()
    if text and not text.endswith("\n"):
        lines = lines[:-1]  # The agent may still be writing the last record.
    for line in lines:
        if line.startswith("{"):
            rows.append(json.loads(line))
    return rows


def inspect(directory):
    report = {"t": time.time()}
    for key, filename in (("launch", "agent-process.json"), ("exit", "agent-exit.json")):
        path = directory / filename
        report[key] = checked(lambda: json.loads(path.read_text())) if path.exists() else {"value": None}
    expected = report["launch"].get("value")
    report["process"] = checked(lambda: process(expected["pid"])) if expected else {"error": "no launch record"}
    actual = report["process"].get("value")
    identity = bool(expected and actual and not expected.get("error") and same_process(expected, actual))
    report["identity"] = identity
    report["kernel"] = checked(lambda: kernel_state(actual["pid"], socket.if_nametoindex("eth0"))) if identity else {
        "error": "recorded agent process unavailable"}
    report["addresses"] = checked(lambda: command("ip", "-j", "-4", "addr", "show"))
    report["routes"] = checked(lambda: command("ip", "-4", "route", "show", "table", "all"))
    report["default_route"] = checked(lambda: command("ip", "-j", "-4", "route", "show", "default"))
    report["neighbours"] = checked(lambda: command("ip", "-j", "-s", "-4", "neigh", "show", "nud", "all", "dev", "eth0"))
    report["arp_announce"] = checked(announce)
    report["verifier_and_errors"] = checked(lambda: (directory / "agent.stderr").read_text())
    report["log"] = checked(lambda: (directory / "translate.log").read_text())
    report["kernel_log"] = checked(lambda: command("dmesg"))
    report["bpftool_net"] = checked(lambda: command("bpftool", "-j", "net", "show", "dev", "eth0"))
    return report


if __name__ == "__main__":
    mode, directory, *args = sys.argv[1:]
    directory = Path(directory)
    if mode == "launch":
        launch(directory, Path(args[0]))
    elif mode == "inspect":
        print(json.dumps(inspect(directory)))
    elif mode == "arp-contrast":
        print(json.dumps(arp_contrast(directory)))
    else:
        sys.exit(f"unknown mode: {mode}")
