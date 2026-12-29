"""Pack the guests' image (netshoot, less its large tools) and Alpine's kernel modules."""
import gzip
import os
import stat
import sys
from pathlib import Path

work, target = Path(sys.argv[1]), sys.argv[2]
MODULES = ("failover", "net_failover", "virtio_net", "af_packet")
INIT = """#!/bin/sh
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
mount -t proc proc /proc; mount -t sysfs sysfs /sys; mount -t devtmpfs dev /dev; mount -t tmpfs run /run
for m in %s; do insmod /lib/modules/$m.ko.gz; done
ip link set lo up
while :; do python3 /guestd.py; echo "guestd ended: $?"; sleep 1; done
""" % " ".join(MODULES)
SKIP = ("usr/local", "usr/share", "usr/lib/python3.14/test", "usr/lib/perl5", "root", "proc", "sys", "dev", "tmp",
        "run", "var", "usr/libexec", "lib/modules")
BIG = 2 * 2 ** 20
KEEP = ("libpython", "libcrypto", "libstdc++")


def pack(out):
    count = 0

    def entry(name, mode, data=b"", modified=0):
        nonlocal count
        count += 1
        raw = name.encode() + b"\0"
        fields = [count, mode, 0, 0, 1, modified, len(data), 0, 0, 0, 0, len(raw), 0]
        head = b"070701" + b"".join(b"%08x" % f for f in fields) + raw
        out.write(head + bytes(-len(head) % 4) + data + bytes(-len(data) % 4))
    root = work / "rootfs"
    for directory, names, files in os.walk(root):
        base = Path(directory).relative_to(root)
        for name in sorted(list(names) + files):
            path, inner = Path(directory, name), str(base / name)
            if inner in SKIP or ".opt-" in name:
                names[:] = [n for n in names if n != name]
                continue
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode):
                entry(inner, info.st_mode, os.readlink(path).encode())
            elif stat.S_ISDIR(info.st_mode):
                entry(inner, 0o40755)
            elif stat.S_ISREG(info.st_mode) and (info.st_size < BIG or name.startswith(KEEP)):
                entry(inner, info.st_mode, path.read_bytes(), int(info.st_mtime))  # Python's caches need it
    for name in ("proc", "sys", "dev", "run", "tmp", "var", "root", "lib/modules"):
        entry(name, 0o40755)
    entry("var/run", 0o120777, b"/run")
    for name in MODULES:
        entry(f"lib/modules/{name}.ko.gz", 0o100644, next(work.glob(f"kernel/**/{name}.ko.gz")).read_bytes())
    entry("guestd.py", 0o100644, Path(__file__).with_name("guestd.py").read_bytes())
    entry("init", 0o100755, INIT.encode())
    entry("TRAILER!!!", 0)


with gzip.open(target, "wb", 1) as archive:
    pack(archive)
