# Put into the lab's guestd.py, before answer(): what Virtax's init does for a guest service and for the machine's own
# command, and the guest's end of a byte stream to the service's socket.
import ctypes
import itertools
import select
import socket
import time

HOME, SOCKET = "/virtax/services/parallax-agent", "/run/virtax/services/parallax-agent.sock"
LINKS, NUMBERS, COMMAND = {}, itertools.count(), []
# spawn.rs, mounts_of_its_own(): every `vx machine exec` gets its own mounts, and a new /proc in place of the command's
JOINED = ("umount -l /proc && mount -t proc -o nosuid,nodev,noexec proc /proc && exec \"$@\"")


def service():
    """As guest/init/src/services.rs starts it: its own directory, PATH alone, the socket last."""
    os.makedirs(os.path.dirname(SOCKET), exist_ok=True)
    write(HOME + "/bin/parallax-agent", "755", PROGRAM)
    with open("/run/service.log", "ab") as log:
        child = subprocess.Popen([HOME + "/bin/parallax-agent", "service", "/run/parallax-agent", SOCKET], cwd=HOME,
                                 env={"PATH": os.environ["PATH"]}, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
    threading.Thread(target=child.wait, daemon=True).start()
    with open("/dev/kmsg", "w") as log:  # Virtax's init logs there too
        log.write(f"virtax-init: INFO a guest service runs service=parallax-agent pid={child.pid}\n")
    return 0, b"", b""


def begin(words, stacked=True):
    """The machine's own command, as spawn.rs, command(): in process and mount namespaces of its own, with a new /proc
    over the init's. The service stays outside, in the init's. `stacked` false is no Virtax: it takes the init's away."""
    subprocess.run("mount --make-rshared / && mount --make-private /proc", shell=True, check=True)  # disks.rs
    over = "mount -t proc proc /proc" if stacked else "mount --make-rslave / && umount -l /proc && mount -t proc proc /proc"
    outer = subprocess.Popen(["unshare", "--pid", "--mount", "--fork", "--propagation", "unchanged", "sh", "-c",
                              over + ' && exec "$@"', "sh", *words], cwd="/", stdin=subprocess.DEVNULL)
    end = time.monotonic() + 20
    while time.monotonic() < end:
        with open(f"/proc/{outer.pid}/task/{outer.pid}/children") as children:
            pid = children.read().split()
        if pid:
            with open(f"/proc/{pid[0]}/cmdline", "rb") as line:
                if line.read().decode().rstrip("\0").split("\0") == words:
                    COMMAND.append(pid[0])
                    return 0, b"", b""
        time.sleep(0.02)
    return 1, b"", b"the command did not start"


outside = execute  # in the init's own namespaces, where no `vx machine exec` gets once the command runs


def execute(words, seconds):  # noqa: F811
    """exec.rs, spawn.rs join(): in the namespaces of the machine's own command."""
    if not COMMAND:
        return outside(words, seconds)
    return outside(["nsenter", "-t", COMMAND[0], "-p", "-m", "unshare", "-m", "--propagation", "slave",
                    "sh", "-c", JOINED, "sh", *words], seconds)


def detach(direction):
    """Takes the worker's classifier off eth0 while the worker keeps its file descriptors (BPF_LINK_DETACH)."""
    libc, done = ctypes.CDLL(None, use_errno=True), 0
    for info in glob.glob("/proc/[0-9]*/fdinfo/*"):
        try:
            with open(info) as source:
                fields = dict(line.split(":\t", 1) for line in source.read().splitlines() if ":\t" in line)
        except OSError:
            continue
        if fields.get("link_type") == "tcx" and fields.get("attach_type", "").endswith(f"({direction})"):
            for command, size in ((30, 12), (34, 4)):  # BPF_LINK_GET_FD_BY_ID, then BPF_LINK_DETACH
                number = int(fields["link_id"]) if command == 30 else fd_
                data = ctypes.create_string_buffer(number.to_bytes(4, "little") + bytes(size - 4), size)
                fd_ = libc.syscall(321, command, data, size)
                done += command == 34 and fd_ == 0
    return (0 if done else 1), b"", b"" if done else b"no such link"


def dial():
    end = time.monotonic() + 5
    while True:
        link = socket.socket(socket.AF_UNIX)
        try:
            link.connect(SOCKET)
            break
        except OSError as error:
            link.close()
            if time.monotonic() > end:
                return 7, b"", str(error).encode()
            time.sleep(0.05)
    number = next(NUMBERS)
    LINKS[number] = link
    return 0, str(number).encode(), b""


def push(number, data):
    LINKS[number].sendall(base64.b64decode(data))
    return 0, b"", b""


def pull(number):
    link = LINKS[number]
    if not select.select([link], [], [], 20)[0]:
        return 0, b"", b""
    return 0, link.recv(65536), b""


def hang_up(number):
    try:
        LINKS.pop(number).shutdown(socket.SHUT_RDWR)  # ends a pull() that still waits; closed with its last user
    except OSError:
        pass
    return 0, b"", b""


