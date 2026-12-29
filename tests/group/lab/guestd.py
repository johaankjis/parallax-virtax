"""Init's part inside a lab guest: commands, files and network settings over a virtio port."""
import base64
import glob
import json
import os
import subprocess
import threading

LOCK = threading.Lock()


def network(address, name):
    """In the order of Virtax 0.1.19's guest/init/src/nets/mod.rs, apply()."""
    mac = "02:00:" + ":".join(f"{int(part):02x}" for part in address.split("."))
    batch = f"""link set eth0 down
link set eth0 address {mac}
link set eth0 mtu 1450
addr flush dev eth0 scope global
addr add {address}/32 dev eth0
link set eth0 up
route replace 10.64.0.1 dev eth0 scope link proto static
route replace default via 10.64.0.1 dev eth0 proto static onlink
"""
    subprocess.run(["ip", "-batch", "-"], input=batch.encode(), check=True, capture_output=True)
    with open("/etc/resolv.conf", "w") as out:
        out.write("nameserver 10.64.0.1\noptions timeout:2\n")
    subprocess.run(["hostname", name], check=True)
    return 0, b"", b""


def execute(words, seconds):
    try:
        done = subprocess.run(words, stdin=subprocess.DEVNULL, capture_output=True, timeout=seconds, cwd="/")
        return done.returncode, done.stdout, done.stderr
    except subprocess.TimeoutExpired:
        return 124, b"", b"timed out in the guest"
    except OSError as error:
        return 127, b"", str(error).encode()


def write(path, mode, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as out:
        out.write(base64.b64decode(data))
    os.chmod(path, int(mode, 8))
    return 0, b"", b""


def read(path):
    with open(path, "rb") as source:
        return 0, source.read(), b""


def answer(port, request):
    try:
        code, out, error = globals()[request["do"]](*request["with"])
    except Exception as problem:  # noqa: BLE001
        code, out, error = 1, b"", repr(problem).encode()
    line = json.dumps({"id": request["id"], "rc": code, "out": base64.b64encode(out).decode(),
                       "err": base64.b64encode(error).decode()}).encode() + b"\n"
    with LOCK:
        while line:
            line = line[os.write(port, line):]


fd = os.open(glob.glob("/dev/vport*p1")[0], os.O_RDWR)
buffer = b""
while True:
    buffer += os.read(fd, 65536)
    while b"\n" in buffer:
        row, buffer = buffer.split(b"\n", 1)
        threading.Thread(target=answer, args=(fd, json.loads(row)), daemon=True).start()
