"""Runs inside the disposable guests of live_group.py. Linux, stdlib and iproute2 only."""
import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

import tcp_proof
from agent_probe import announce, checked, command, process, read_fdinfo, same_process, write_json


def confirmed(pid, argv, seconds=10):
    """The agent's identity, once the process really runs it: Popen may return while the child is still
    a copy of this one, and the kernel changes the program before its arguments. So both must be the
    agent's, in two readings. Bounded; without confirmation the last thing seen is kept as evidence."""
    began, wanted, last = time.monotonic(), os.path.realpath(argv[0]), None
    while True:
        seen = checked(lambda: process(pid))
        waited = round(time.monotonic() - began, 3)
        value = seen.get("value", {})
        if value.get("exe") == wanted and value.get("argv") == argv and value == last:
            return {**value, "confirmed": True, "waited": waited}
        last = value
        if waited > seconds or seen.get("value", {}).get("state") in ("Z", "X", "x"):
            return {"pid": pid, **seen.get("value", {}), "confirmed": False, "waited": waited,
                    "error": seen.get("error", "the process never ran the agent")}
        time.sleep(0.01)


def launch(directory, binary):
    """Start the agent in a generation's directory and record how it ends."""
    with (directory / "agent.log").open("wb") as out, (directory / "agent.stderr").open("wb") as err:
        argv = [str(binary), "group", str(directory)]
        child = subprocess.Popen(argv, stdout=out, stderr=err)
        write_json(directory / "agent-process.json", confirmed(child.pid, argv))
        write_json(directory / "agent-exit.json", {"returncode": child.wait()})


def attachments(pid):
    index = str(socket.if_nametoindex("eth0"))
    found = {}
    for direction in ("ingress", "egress"):
        found[direction] = [
            {"link_id": int(row["link_id"]), "prog_id": int(row["prog_id"])}
            for row in read_fdinfo(Path("/proc") / str(pid)) if row.get("link_type") == "tcx"
            and row.get("attach_type", "").endswith(f"({direction})") and row.get("ifindex") == index]
    return found


def inspect(directory):
    report = {"t": time.time()}
    text = lambda name: checked(lambda: (directory / name).read_text())
    record = lambda name: checked(lambda: json.loads((directory / name).read_text()))
    report["status"] = record("status.json")
    report["launch"] = record("agent-process.json")
    report["exit"] = record("agent-exit.json") if (directory / "agent-exit.json").exists() else {"value": None}
    expected = report["launch"].get("value")
    report["process"] = checked(lambda: process(expected["pid"])) if expected else {"error": "no launch record"}
    actual = report["process"].get("value")
    # Each on its own: a doubt about one must not cost the evidence of the other.
    report["identity"] = bool(expected and actual and expected.get("confirmed") and same_process(expected, actual))
    report["attachments"] = checked(lambda: attachments(expected["pid"])) if expected else {"error": "no launch record"}
    report["log"], report["stderr"] = text("agent.log"), text("agent.stderr")
    report["arp_announce"] = checked(announce)
    report["reserved_ports"] = checked(lambda: Path("/proc/sys/net/ipv4/ip_local_reserved_ports").read_text().strip())
    for name in ("tcp", "tcp6"):
        report[name] = checked(lambda: Path("/proc/net", name).read_text())
    ip = lambda *words: checked(lambda: command("ip", "-j", "-4", *words))
    report["addresses"] = ip("addr", "show")
    report["default_route"] = ip("route", "show", "default")
    report["neighbours"] = ip("neigh", "show", "nud", "all", "dev", "eth0")
    report["kernel_log"] = checked(lambda: command("dmesg"))
    return report


def ready(directory, seconds):
    """0 once the launch is confirmed, the process is the same one and it holds one program in each
    direction. Prints what it saw last, whatever that is."""
    end = time.monotonic() + seconds
    while True:
        report = inspect(directory)
        links = report["attachments"].get("value", {})
        good = report["identity"] and sorted(links) == ["egress", "ingress"] and all(len(v) == 1 for v in links.values())
        if good or time.monotonic() > end:
            print(json.dumps(report))
            return 0 if good else 1
        time.sleep(0.2)


def answered(path):
    """Messages of one client log that carry a challenge from both ends."""
    count = 0
    for line in tcp_proof.lines_of(path):
        row = json.loads(line)
        count += row["event"] == "ack" and bool(row["client_challenge"] and row["server_challenge"])
    return count


def messages(path):
    return sum('"event":"ack"' in line for line in tcp_proof.lines_of(path))


def await_all(counter, seconds, count, paths, more):
    """Until every log has `count` (with `more`: that many more than now)."""
    base = {path: counter(path) if more else 0 for path in paths}
    end = time.monotonic() + seconds
    while True:
        now = {path: counter(path) - base[path] for path in paths}
        good = all(value >= count for value in now.values())
        if good or time.monotonic() > end:
            print(json.dumps({Path(path).parent.name: value for path, value in now.items()}))
            return 0 if good else 1
        time.sleep(0.1)


def pinned_client(port, arguments):
    """The unchanged fixture's client, from a chosen local port, so that one port has two peers."""
    def connect(address, timeout):
        sock = socket.socket()
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("", port))
        sock.settimeout(timeout)
        sock.connect(address)
        return sock
    tcp_proof.socket.create_connection = connect
    sys.argv = ["tcp_proof.py", "client", *arguments]
    tcp_proof.main()


QUEUED = 5


def pending_server(port, gate):
    """Accepts nothing until `gate` exists: until then the connection is the kernel's alone."""
    with socket.socket() as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("", port))
        listener.listen()
        tcp_proof.emit("listen", port=port)
        while not gate.exists():
            time.sleep(0.05)
        connection, _ = listener.accept()
        witness = tcp_proof.Witness(connection, "eth0")
        tcp_proof.emit("accept", sock=witness.look())
        with connection, connection.makefile("rb") as reader:
            for line in reader:
                tcp_proof.emit("line", text=line.decode(), sock=witness.look())
                connection.sendall(line)
        tcp_proof.emit("end")


def pending_client(host, port):
    with socket.create_connection((host, port), timeout=10) as sock:
        sock.settimeout(None)
        witness = tcp_proof.Witness(sock, "eth0")
        for number in range(1, QUEUED + 1):
            sock.sendall(b"queued %d\n" % number)
        tcp_proof.emit("queued", sock=witness.look())
        with sock.makefile("rb") as reader:
            for number in range(1, 2 * QUEUED + 1):
                line = reader.readline()
                tcp_proof.emit("echo", text=line.decode(), sock=witness.look())
                if not line:
                    return
                if number >= QUEUED and number < 2 * QUEUED:
                    sock.sendall(b"later %d\n" % (number + 1))
        while True:  # keep the connection open; closing is not part of the test
            time.sleep(60)


def attempt(host, port, source, source_port, seconds):
    """One new connection. Reports, never raises: refusal is an expected result here."""
    sock = socket.socket()
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.settimeout(seconds)
    result = {"host": host, "port": port, "source": source, "source_port": source_port}
    try:
        sock.bind((source, source_port))
        result["bound"] = True
        sock.connect((host, port))
        result.update(connected=True, local=list(sock.getsockname()))
    except OSError as error:
        result.update(connected=False, error=type(error).__name__)
    finally:
        sock.close()
    print(json.dumps(result))


def main(mode, *rest):
    if mode == "launch":
        launch(Path(rest[0]), Path(rest[1]))
    elif mode == "inspect":
        print(json.dumps(inspect(Path(rest[0]))))
    elif mode == "ready":
        return ready(Path(rest[0]), float(rest[1]))
    elif mode in ("answered", "advance", "messages"):
        counter = answered if mode == "answered" else messages
        return await_all(counter, float(rest[0]), int(rest[1]), rest[2:], mode == "advance")
    elif mode == "client":
        pinned_client(int(rest[0]), rest[1:])
    elif mode == "pending-server":
        pending_server(int(rest[0]), Path(rest[1]))
    elif mode == "pending-client":
        pending_client(rest[0], int(rest[1]))
    elif mode == "attempt":
        attempt(rest[0], int(rest[1]), rest[2], int(rest[3]), float(rest[4]))
    else:
        return f"unknown mode: {mode}"
    return 0


if __name__ == "__main__":
    os.umask(0o022)
    sys.exit(main(*sys.argv[1:]))
