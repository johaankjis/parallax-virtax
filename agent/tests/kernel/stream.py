"""One-way numbered data, as fast as it goes. One JSON line per event on standard output.

stream.py sink PORT PAUSE      checks every number; reads nothing while PAUSE exists
stream.py source HOST PORT     never reconnects
"""
import os
import socket
import struct
import sys
import time
from pathlib import Path

from traffic import log

BLOCK = 1024


def sink(port, pause):
    listener = socket.create_server(("0.0.0.0", port))
    log("listen")
    connection, _ = listener.accept()
    inode, expected, pending, told = os.fstat(connection.fileno()).st_ino, 0, b"", 0
    try:
        while True:
            while pause.exists():
                time.sleep(0.05)
            data = connection.recv(65536)
            if not data:
                return log("end", seq=expected, inode=inode)
            pending += data
            whole = len(pending) // 8
            numbers = struct.unpack(f"!{whole}Q", pending[:whole * 8])
            if numbers != tuple(range(expected, expected + whole)):
                return log("wrong", seq=expected, inode=inode)
            expected, pending = expected + whole, pending[whole * 8:]
            if time.monotonic() - told > 0.2:
                told = time.monotonic()
                log("got", seq=expected, inode=inode)
    except OSError as error:
        log("error", error=str(error), inode=inode)


def source(host, port):
    connection = socket.create_connection((host, port))
    connection.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 65536)
    inode, number = os.fstat(connection.fileno()).st_ino, 0
    log("connect", inode=inode)
    try:
        while True:
            connection.sendall(struct.pack(f"!{BLOCK}Q", *range(number, number + BLOCK)))
            number += BLOCK
            time.sleep(0.02)
    except OSError as error:
        log("error", error=str(error), inode=inode)


if __name__ == "__main__":
    mode, *rest = sys.argv[1:]
    sink(int(rest[0]), Path(rest[1])) if mode == "sink" else source(rest[0], int(rest[1]))
