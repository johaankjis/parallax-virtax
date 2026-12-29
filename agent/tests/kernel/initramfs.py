"""Pack the parts of the netshoot root filesystem the scenario needs into an initramfs."""
import gzip
import os
import stat
import sys
from pathlib import Path

work, target, tcp, here, *agents = map(Path, sys.argv[1:])
INIT = """#!/bin/sh
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin PYTHONDONTWRITEBYTECODE=1
mount -t proc proc /proc; mount -t sysfs sysfs /sys; mount -t devtmpfs dev /dev; mount -t tmpfs run /run
for m in af_packet veth; do insmod $(find /lib/modules -name "$m.ko*"); done
echo "KERNEL $(uname -r)"
for s in scenario group_scenario block_scenario; do
  grep -q "only=" /proc/cmdline && ! grep -q "only=$s " /proc/cmdline && continue
  python3 /work/$s.py $(sed -n 's/.*args=\\([^ ]*\\).*/\\1/p' /proc/cmdline) && echo "PASSED $s" || echo "FAILED $s"
done
echo SCENARIOS-DONE
poweroff -f
"""
SKIP = ("usr/local", "usr/share", "usr/lib/python3.14/test", "root", "proc", "sys", "dev", "tmp", "run", "var")
BIG = 12 * 2 ** 20  # large command-line tools the scenario never calls

with gzip.open(target, "wb", 1) as out:
    count = 0

    def entry(name, mode, data=b""):
        global count
        count += 1
        raw = name.encode() + b"\0"
        fields = [count, mode, 0, 0, 1, 0, len(data), 0, 0, 0, 0, len(raw), 0]
        head = b"070701" + b"".join(b"%08x" % f for f in fields) + raw
        out.write(head + bytes(-len(head) % 4) + data + bytes(-len(data) % 4))

    def tree(root, prefix="", skip=()):
        for directory, names, files in os.walk(root):
            base = os.path.relpath(directory, root)
            base = "" if base == "." else base + "/"
            for name in list(names) + files:
                path, inner = Path(directory, name), base + name
                if any(inner == s or inner.startswith(s + "/") for s in skip) or "__pycache__" in inner:
                    if name in names:
                        names.remove(name)
                    continue
                info = path.lstat()
                if stat.S_ISLNK(info.st_mode):
                    entry(prefix + inner, info.st_mode, os.readlink(path).encode())
                elif stat.S_ISDIR(info.st_mode):
                    entry(prefix + inner, 0o40755)
                elif stat.S_ISREG(info.st_mode) and (prefix or ".so" in name or info.st_size < BIG):
                    entry(prefix + inner, info.st_mode, path.read_bytes())

    tree(work / "rootfs", skip=SKIP)
    for name in ("proc", "sys", "dev", "run", "tmp", "var", "root", "work", "lib/modules"):
        entry(name, 0o40755)
    entry("var/run", 0o120777, b"/run")
    modules = next((work / "kernel").glob("**/modules/*/modules.dep")).parent
    entry("lib/modules/" + modules.name, 0o40755)
    for path in modules.glob("**/*.ko*"):
        if path.name.split(".")[0] in ("af_packet", "veth"):
            entry("lib/modules/" + path.name, 0o100644, path.read_bytes())
    for path in list(tcp.glob("*.py")) + list(here.glob("*.py")):
        entry("work/" + path.name, 0o100644, path.read_bytes())
    for label, path in zip(("after", "before"), agents):
        entry("work/agent-" + label, 0o100755, path.read_bytes())
    entry("parallax-disposable-vm", 0o100644)
    entry("init", 0o100755, INIT.encode())
    entry("TRAILER!!!", 0)
