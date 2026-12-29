#!/usr/bin/env python3
"""Parallax M1 TCP continuity fixture. No virtax API calls; Linux, Python 3 stdlib only.

Both endpoints log what the kernel says about their socket beside every numbered
message, so a replacement connection is visible even when the application hides it.
"""
import argparse
import fcntl
import json
import os
import re
import socket
import struct
import threading
import time
import uuid
from pathlib import Path

PRINT_LOCK = threading.Lock()
NONCE = re.compile(r"[0-9a-f]{32}")
SO_COOKIE = 57
SIOCGIFADDR = 0x8915
ESTABLISHED = 1
ROLES = ("client", "server")
BRANCHES = ("original", "fork")
# What must never change while one TCP connection lives, in a fork included.
IDENTITY = ("pid", "start", "fd", "inode", "cookie", "local", "peer")


# --- evidence ---------------------------------------------------------------

def emit(event, **fields):
    with PRINT_LOCK:
        print(json.dumps(dict(event=event, t=time.time(), **fields), separators=(",", ":")),
              flush=True)


def process_start():
    """Start time of this process in clock ticks since boot; with the pid, names it uniquely."""
    return int(Path("/proc/self/stat").read_text().rsplit(")", 1)[1].split()[19])


def nic_address(interface):
    """The interface's address now, which changes in a fork while the socket's does not."""
    request = struct.pack("256s", interface.encode()[:15])
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        try:
            return socket.inet_ntoa(fcntl.ioctl(probe, SIOCGIFADDR, request)[20:24])
        except OSError:
            return None


def unacked(sock):
    return struct.unpack_from("I", sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_INFO, 256), 24)[0]


class Witness:
    """Reads one socket's identity and byte counters from the kernel."""

    def __init__(self, sock, interface):
        self.sock, self.interface = sock, interface
        self.start = process_start()
        self.read = 0  # bytes the application has taken from the socket

    def look(self):
        # struct tcp_info: state @0, total_retrans @100, bytes_acked @120, bytes_received @128
        info = self.sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_INFO, 256)
        cookie = struct.unpack("Q", self.sock.getsockopt(socket.SOL_SOCKET, SO_COOKIE, 8))[0]
        return dict(pid=os.getpid(), start=self.start, fd=self.sock.fileno(),
                    inode=os.fstat(self.sock.fileno()).st_ino, cookie=cookie,
                    local=list(self.sock.getsockname()), peer=list(self.sock.getpeername()),
                    state=info[0], retrans=struct.unpack_from("I", info, 100)[0],
                    acked=struct.unpack_from("Q", info, 120)[0],
                    received=struct.unpack_from("Q", info, 128)[0],
                    read=self.read, nic=nic_address(self.interface))


# --- protocol ---------------------------------------------------------------

def encode(message):
    return (json.dumps(message, separators=(",", ":")) + "\n").encode()


def request_message(session, seq, challenge):
    return dict(session=session, seq=seq, client_challenge=challenge)


def ack_message(connection, session, seq, client_challenge, server_challenge):
    return dict(connection=connection, session=session, seq=seq,
                client_challenge=client_challenge, server_challenge=server_challenge)


def receive(reader, witness):
    line = reader.readline(4097)
    if not line or len(line) > 4096 or not line.endswith(b"\n"):
        raise RuntimeError("EOF or invalid protocol line")
    witness.read += len(line)
    return json.loads(line)


def challenge(control):
    """The nonce placed in this machine after the fork, or "" while there is none."""
    if control is None:
        return ""
    try:
        text = (control / "challenge").read_text().strip()
    except FileNotFoundError:
        return ""
    return text if NONCE.fullmatch(text) else ""  # a half-written file counts as none


def handle(conn, args):
    with conn:
        conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        witness = Witness(conn, args.iface)
        connection = uuid.uuid4().hex  # generated once per accepted socket
        emit("accept", connection=connection, sock=witness.look())
        try:
            with conn.makefile("rb") as reader:
                last, session = 0, None
                while True:
                    request = receive(reader, witness)
                    session = session or request["session"]
                    if request["session"] != session or request["seq"] != last + 1:
                        raise RuntimeError("unexpected session or sequence")
                    last += 1
                    ack = ack_message(connection, session, last, request["client_challenge"],
                                      challenge(args.control))
                    emit("receive", **ack, sock=witness.look())
                    conn.sendall(encode(ack))
        except Exception as exc:
            emit("close", connection=connection, detail=str(exc))


def server(args):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind((args.bind, args.port))
        listener.listen()
        emit("listen", bind=args.bind, port=args.port)
        while True:
            conn, _ = listener.accept()
            threading.Thread(target=handle, args=(conn, args), daemon=True).start()


def barrier(sock, control, session, sequence):
    """While the hold file exists, stay idle with the socket open and nothing in flight."""
    if control is None or not (control / "hold").exists():
        return
    while unacked(sock):
        time.sleep(0.01)
    emit("hold", session=session, seq=sequence)
    while (control / "hold").exists():
        time.sleep(0.05)
    emit("release", session=session, seq=sequence)


def client(args):
    session = uuid.uuid4().hex  # generated once at process start
    sequence, connection = 0, None
    try:
        # Exactly one connect call: no retry or reconnect path.
        with socket.create_connection((args.host, args.port), timeout=10) as sock:
            sock.settimeout(10 if args.count else None)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            witness = Witness(sock, args.iface)
            emit("connect", session=session, sock=witness.look())
            with sock.makefile("rb") as reader:
                while not args.count or sequence < args.count:
                    barrier(sock, args.control, session, sequence)
                    started = time.monotonic()
                    sequence += 1
                    mine = challenge(args.control)
                    sock.sendall(encode(request_message(session, sequence, mine)))
                    ack = receive(reader, witness)
                    connection = connection or ack["connection"]
                    if ack != ack_message(connection, session, sequence, mine,
                                          ack["server_challenge"]):
                        raise RuntimeError("ACK mismatch or server accepted a different connection")
                    emit("ack", **ack, sock=witness.look())
                    if not args.count or sequence < args.count:
                        time.sleep(max(0, args.interval - (time.monotonic() - started)))
    except Exception as exc:
        emit("fatal", session=session, seq=sequence, detail=str(exc))
        raise SystemExit(1)


# --- verification -----------------------------------------------------------

class Rejected(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise Rejected(message)


def lines_of(path):
    """Whole lines only: a live log may be copied in the middle of its last one."""
    text = Path(path).read_text()
    return text[:text.rfind("\n") + 1].splitlines()


def identity(sock):
    return {key: sock[key] for key in IDENTITY}


def check_messages(path, opened, rows, message_bytes):
    """One unbroken kernel socket carried messages 1..n, and nothing else, to this end."""
    require(rows, f"{path}: no messages")
    first, total, acked = rows[0], 0, opened["sock"]["acked"]
    for number, row in enumerate(rows, 1):
        where, sock = f"{path}: message {number}", row["sock"]
        require(row["seq"] == number, f"{where}: gap or repeat (got {row['seq']})")
        require((row["session"], row["connection"]) == (first["session"], first["connection"]),
                f"{where}: application identity changed")
        require(identity(sock) == identity(opened["sock"]),
                f"{where}: kernel socket identity changed (reconnect)")
        require(sock["state"] == ESTABLISHED, f"{where}: socket is not ESTABLISHED")
        total += len(message_bytes(row))
        # A new socket starts its count at zero, so carried-on counters cannot hide one.
        require(sock["received"] == sock["read"] == total,
                f"{where}: kernel received {sock['received']} bytes, messages 1..{number} "
                f"are {total} (reconnect or foreign data)")
        require(sock["acked"] >= acked, f"{where}: acknowledged bytes went backwards")
        acked = sock["acked"]


def load_client(path):
    rows = [json.loads(line) for line in lines_of(path)]
    require(rows and rows[0]["event"] == "connect", f"{path}: missing initial connect")
    require(sum(row["event"] == "connect" for row in rows) == 1,
            f"{path}: reconnect or process restart")
    for row in rows[1:]:
        require(row["event"] in ("ack", "hold", "release"),
                f"{path}: unexpected event {row['event']}: {row.get('detail')}")
    acks = [row for row in rows if row["event"] == "ack"]
    check_messages(path, rows[0], acks, lambda row: encode(ack_message(
        row["connection"], row["session"], row["seq"],
        row["client_challenge"], row["server_challenge"])))
    require(rows[0]["session"] == acks[0]["session"], f"{path}: session changed after connect")
    return rows[0], acks


def load_server(path, connection, others=()):
    """The one proven connection's rows; any accept beyond it and `others` is a failure."""
    rows = [json.loads(line) for line in lines_of(path)]
    require(rows and rows[0]["event"] == "listen", f"{path}: missing initial listen")
    require(sum(row["event"] == "listen" for row in rows) == 1, f"{path}: server restarted")
    accepts = [row for row in rows if row["event"] == "accept"]
    require([row["connection"] for row in accepts].count(connection) == 1,
            f"{path}: the client's connection was not accepted exactly once")
    extra = {row["connection"] for row in accepts} - {connection} - set(others)
    require(not extra, f"{path}: {len(extra)} unexpected further connection(s) accepted")
    mine = [row for row in rows if row.get("connection") == connection]
    require(not any(row["event"] == "close" for row in mine), f"{path}: the connection closed")
    receives = [row for row in mine if row["event"] == "receive"]
    opened = next(row for row in accepts if row["connection"] == connection)
    check_messages(path, opened, receives, lambda row: encode(request_message(
        row["session"], row["seq"], row["client_challenge"])))
    return opened, receives


def check_prefix(before, after):
    old, new = lines_of(before), lines_of(after)
    require(new[:len(old)] == old, f"{after}: does not extend {before}")


def check_branch(directory, nonces, minimum):
    """Both ends of one machine pair kept one TCP connection between two observations."""
    path = lambda role, when: Path(directory) / f"{role}-{when}.jsonl"
    result = {}
    for role in ROLES:
        check_prefix(path(role, "before"), path(role, "after"))
    _, before = load_client(path("client", "before"))
    connection = before[0]["connection"]
    load_server(path("server", "before"), connection)
    result["client"] = load_client(path("client", "after"))
    result["server"] = load_server(path("server", "after"), connection)
    ends = [result[role][0]["sock"] for role in ROLES]
    require(ends[0]["local"] == ends[1]["peer"] and ends[0]["peer"] == ends[1]["local"],
            f"{directory}: the two ends are not one TCP connection (proxy between them?)")
    require(result["client"][1][0]["session"] == result["server"][1][0]["session"],
            f"{directory}: client and server logs are of different sessions")
    require(len(result["server"][1]) >= len(result["client"][1]),
            f"{directory}: server log is missing messages the client saw acknowledged")
    for role in ROLES:
        rows = result[role][1]
        for name in ROLES:
            seen = {row[f"{name}_challenge"] for row in rows} - {"", nonces[name]}
            require(not seen, f"{directory}: {role} log carries a challenge of another branch")
        answered = [row for row in rows if all(
            row[f"{name}_challenge"] == nonces[name] for name in ROLES)]
        require(len(answered) >= minimum and answered == rows[-len(answered):],
                f"{directory}: {role} has only {len(answered)} messages carrying both fresh "
                f"challenges; need {minimum}, unbroken to the end")
        require(answered[0]["seq"] > len(before),
                f"{directory}: challenge was answered before the 'before' observation")
        result[role + "_answered"] = answered
    acks = result["client"][1]
    result["gap"] = max((b["t"] - a["t"] for a, b in zip(acks, acks[1:])), default=0)
    return result


def shared_prefix(first, second):
    count = 0
    for one, two in zip(lines_of(first), lines_of(second)):
        if one != two:
            break
        count += 1
    return count


def check_fork(directory, challenges, minimum, stable=False):
    """`stable`: sockets use addresses set apart from the network's before the handshake."""
    root = Path(directory)
    nonces = [challenges[branch][role] for branch in BRANCHES for role in ROLES]
    require(len(set(nonces)) == 4 and all(NONCE.fullmatch(nonce) for nonce in nonces),
            "the four challenges must be distinct 32-digit hex nonces")
    seen = {branch: check_branch(root / branch, challenges[branch], minimum)
            for branch in BRANCHES}
    nics = []
    for role in ROLES:
        original, fork = (seen[branch][role] for branch in BRANCHES)
        require(original[0] == fork[0], f"{role}: original and fork did not inherit one socket")
        paths = [root / branch / f"{role}-after.jsonl" for branch in BRANCHES]
        history = [json.loads(line) for line in lines_of(paths[0])[:shared_prefix(*paths)]]
        shared = sum(row["event"] in ("ack", "receive") for row in history)
        require(shared >= minimum, f"{role}: only {shared} messages of shared history before "
                                   f"the capture; need {minimum}")
        socket_ip = original[0]["sock"]["local"][0]
        for branch in BRANCHES:
            addresses = {row["sock"]["nic"] for row in seen[branch][role + "_answered"]}
            require(len(addresses) == 1 and None not in addresses,
                    f"{branch} {role}: network address missing or changing: {addresses}")
            nics.append(addresses.pop())
        if stable:
            require(nics[-2] != socket_ip, f"{role}: original's socket is on its network "
                                           "address, not a stable one")
        else:
            require(nics[-2] == socket_ip, f"{role}: original is not at its socket's address")
        require(nics[-1] != socket_ip, f"{role}: fork has the original's address; not a fork "
                                       "on its own network identity")
        print(f"{role}: {shared} messages shared before the capture, then original and fork "
              f"diverge on one inherited socket ({socket_ip}; fork is at {nics[-1]})")
    require(len(set(nics)) == 4, "the four machines do not have four distinct addresses")

    opened, acks = load_client(root / "fork" / "probe.jsonl")
    connection = seen["fork"]["client"][1][0]["connection"]
    fresh = acks[0]["connection"]
    require(fresh != connection, "probe is not a separate connection")
    require(opened["sock"]["peer"][0] == nics[3],
            f"probe reached {opened['sock']['peer'][0]}, not the fork's server at {nics[3]}")
    require(opened["sock"]["local"][0] == nics[1], "probe did not come from the fork's client")
    for branch, others in (("original", ()), ("fork", (fresh,))):
        final = root / branch / "server-final.jsonl"
        check_prefix(root / branch / "server-after.jsonl", final)
        load_server(final, connection, others)
    accepted = [json.loads(line) for line in lines_of(root / "fork" / "server-final.jsonl")]
    require(any(row["event"] == "accept" and row["connection"] == fresh for row in accepted),
            "the fork's server did not accept the probe")
    for branch in BRANCHES:
        print(f"{branch}: {len(seen[branch]['client_answered'])} challenged messages both ways; "
              f"longest silence {seen[branch]['gap']:.2f} s")


def verify_branch(args):
    seen = check_branch(args.dir, dict(client=args.client_challenge,
                                       server=args.server_challenge), args.minimum)
    print(f"PASS (one pair only, NOT a fork result): one TCP connection carried "
          f"{len(seen['client'][1])} messages; longest silence {seen['gap']:.2f} s")


def verify_fork(args):
    check_fork(args.dir, json.loads((Path(args.dir) / "challenges.json").read_text()),
               args.minimum, args.stable)
    print("PASS (logs): one TCP connection continued in both branches, and a new one works in "
          "the fork.")
    print("Logs cannot prove where they were collected: keep the machine, network and packet "
          "evidence too.")


def new_challenges(_args):
    print(json.dumps({branch: {role: uuid.uuid4().hex for role in ROLES}
                      for branch in BRANCHES}, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    ends = argparse.ArgumentParser(add_help=False)
    ends.add_argument("--port", type=int, default=9000)
    ends.add_argument("--iface", default="eth0", help="interface whose address is logged")
    ends.add_argument("--control", type=Path,
                      help="directory polled for 'challenge' (both ends) and 'hold' (client)")
    sub = commands.add_parser("server", parents=[ends])
    sub.add_argument("--bind", default="0.0.0.0")
    sub.set_defaults(run=server)
    sub = commands.add_parser("client", parents=[ends])
    sub.add_argument("host")
    sub.add_argument("--interval", type=float, default=0.1)
    sub.add_argument("--count", type=int, default=0,
                     help="zero means run continuously; one for a fresh probe")
    sub.set_defaults(run=client)
    commands.add_parser("challenges", help="print four fresh nonces").set_defaults(
        run=new_challenges)
    check = argparse.ArgumentParser(add_help=False)
    check.add_argument("--dir", required=True)
    check.add_argument("--minimum", type=int, default=20)
    sub = commands.add_parser("verify-branch", parents=[check], help="continuity of one pair")
    for role in ROLES:
        sub.add_argument(f"--{role}-challenge", required=True)
    sub.set_defaults(run=verify_branch)
    sub = commands.add_parser("verify-fork", parents=[check], help="the Milestone 1 log gate")
    sub.add_argument("--stable", action="store_true",
                     help="sockets were opened on stable addresses, translated from the start")
    sub.set_defaults(run=verify_fork)
    args = parser.parse_args()
    if args.command == "client" and (args.count < 0 or args.interval <= 0):
        parser.error("count must be >= 0 and interval > 0")
    if args.command.startswith("verify") and args.minimum < 1:
        parser.error("minimum must be >= 1")
    try:
        args.run(args)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        parser.exit(1, f"FAIL: {type(exc).__name__}: {exc}\n")


if __name__ == "__main__":
    main()
