"""Many plain TCP connections that never reconnect. One JSON line per event on standard output.

traffic.py server PORT [--dual] [--late FILE]    echo; --late accepts only once FILE exists
traffic.py client DIRECTORY ID=HOST:PORT[:LOCALPORT] ...
A client sends a number, waits for its echo and goes on. DIRECTORY/abort-ID resets connection ID.
"""
import json
import os
import socket
import struct
import sys
import threading
import time
from pathlib import Path

lock = threading.Lock()


def log(event, **fields):
    with lock:
        print(json.dumps({"event": event, "t": time.time(), **fields}), flush=True)


def echo(connection, peer):
    log("accept", peer=peer)
    try:
        with connection:
            while data := connection.recv(4096):
                connection.sendall(data)
        log("end", peer=peer)
    except OSError as error:
        log("reset", peer=peer, error=str(error))


def server(port, dual, late):
    listener = socket.socket(socket.AF_INET6 if dual else socket.AF_INET)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    if dual:
        listener.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
    listener.bind(("::" if dual else "0.0.0.0", port))
    listener.listen(64)
    log("listen", port=port)
    while late and not late.exists():
        time.sleep(0.1)
    while True:
        connection, peer = listener.accept()
        threading.Thread(target=echo, args=(connection, [peer[0].replace("::ffff:", ""), peer[1]]),
                         daemon=True).start()
        del connection  # or it stays half closed until the next one arrives


def client(directory, name, host, port, local=0):
    connection = socket.socket()
    connection.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    if local:
        connection.bind(("0.0.0.0", int(local)))
    connection.connect((host, int(port)))
    facts = {"id": name, "inode": os.fstat(connection.fileno()).st_ino,
             "local_port": connection.getsockname()[1]}
    log("connect", **facts)
    number, pending = 0, b""
    try:
        while True:
            if (directory / ("abort-" + name)).exists():
                connection.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
                connection.close()
                return log("aborted", **facts)
            number += 1
            connection.sendall(b"%s %d\n" % (name.encode(), number))
            while b"\n" not in pending:
                data = connection.recv(4096)
                if not data:
                    return log("end", **facts)
                pending += data
            line, pending = pending.split(b"\n", 1)
            if line != b"%s %d" % (name.encode(), number) or pending:
                return log("wrong", got=line.decode(errors="replace"), **facts)
            log("echo", seq=number, **facts)
            time.sleep(0.05)
    except OSError as error:
        log("error", error=str(error), **facts)


if __name__ == "__main__":
    mode, first, *rest = sys.argv[1:]
    if mode == "server":
        server(int(first), "--dual" in rest, Path(rest[rest.index("--late") + 1]) if "--late" in rest else None)
    threads = [threading.Thread(target=client, args=(Path(first), part.split("=")[0], *part.split("=")[1].split(":")))
               for part in rest]
    for thread in threads:
        thread.start()
