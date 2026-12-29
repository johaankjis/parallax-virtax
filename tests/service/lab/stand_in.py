#!/usr/bin/env python3
"""The group lab's stand-in for `vx`, with a registered guest service. No Virtax, cloud or root.

  stand_in.py serve WORK DIRECTORY AGENT IMAGE_DIGEST     stand_in.py vx ...

The service binary is the real one, run in the emulated guests as Virtax's init runs it, called over
real gRPC, and captured and restored with the guest's memory. As in Virtax, the machine's own command has process
and mount namespaces of its own, `vx machine exec` enters those, and the service stays outside them. Not modelled:
Virtax's own init, hook and image store, and everything the group lab does not model.
LAB_FAULT, beside the group lab's own: `no-hook` never tells a fork that it was restored, `no-service` has none
registered, `other-binary` runs another program, `crash` ends the service of original b once it is armed,
`service-replaced` starts it again in fork b, `detached` takes fork b's egress classifier off eth0 while its worker still
holds it, `hidden` leaves nothing of the init's processes to be seen from the machine's command.
"""
import base64
import itertools
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import threading
from pathlib import Path

HERE = Path(__file__).resolve().parent
GROUP = HERE.parents[1] / "group/lab"
sys.path.insert(0, str(GROUP))
sys.modules.pop("stand_in", None)
import importlib.util  # noqa: E402
spec = importlib.util.spec_from_file_location("group_stand_in", GROUP / "stand_in.py")
group = importlib.util.module_from_spec(spec)
spec.loader.exec_module(group)
NAME = "parallax-agent"
FAULT = group.FAULT
group.VALUED = (*group.VALUED, "--service")


def field(number, data):
    return bytes([number << 3 | 2, len(data)]) + data


class Guest(group.Guest):
    """A fork's memory may still answer a request made of the original before the capture. Numbers that no other guest
    uses keep that answer from being taken for the answer to a new request."""

    def __init__(self, *arguments, **options):
        super().__init__(*arguments, **options)
        self.numbers = itertools.count(group.secrets.randbits(48))


group.Guest = Guest


class Lab(group.Lab):
    def __init__(self, work, directory, agent, digest):
        self.digest, program = digest, Path(agent).read_bytes() + b"\0" * (FAULT == "other-binary")
        image = Path(directory, "image")
        image.mkdir()
        shutil.copy(GROUP / "image.py", image)
        before, answer, after = (GROUP / "guestd.py").read_bytes().partition(b"\ndef answer(")
        (image / "guestd.py").write_bytes(b"PROGRAM = %r\n" % base64.b64encode(program).decode().encode() + before
                                          + (HERE / "init.py").read_bytes() + answer + after)
        group.__file__ = str(image / "stand_in.py")  # it packs the image.py and guestd.py beside itself
        super().__init__(work, directory)

    def do(self, words):
        if words[:2] == ["machine", "call"]:
            machine, service, method, data = words[2:]
            if service != NAME or "service" not in self.find("machine", machine):
                return 3, b"", b"error: the machine has no such service\n"
            answer = self.call(self.guest(machine), method, base64.b64decode(data))
            if FAULT == "crash" and method.endswith("/Arm") and self.find("machine", machine)["name"].endswith("-b"):
                self.guest(machine).ask("outside", ["pkill", "-9", "-f", "parallax-agent service "], 5)
            return answer
        if words[:2] == ["guest-service", "get"]:
            if FAULT == "no-service":
                return 3, b"", b"error: no guest service parallax-agent\n"
            return 0, json.dumps({"name": NAME, "image": f"127.0.0.1:5000/parallax/agent@sha256:{self.digest}",
                                  "command": ["/bin/parallax-agent", "service", "/run/parallax-agent"],
                                  "hooks": ["after-start-from-point"]}).encode(), b""
        return super().do(words)

    def call(self, guest, method, message):
        """Node speaks gRPC to a socket here; its bytes go to the service's socket in the guest and back."""
        code, out, error = guest.ask("dial")
        if code:
            return 7, b"", b"error: " + error
        number, path = int(out), self.dir / f"{group.secrets.token_hex(3)}.k"
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(str(path))
            listener.listen(1)
            node = subprocess.Popen(["node", str(HERE / "call.mjs"), str(path), method], stdin=subprocess.PIPE,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    env={"PATH": os.environ["PATH"]})  # not QEMU's libraries
            node.stdin.write(message)  # it connects once it has the whole message
            node.stdin.close()
            node.stdin = None
            listener.settimeout(20)
            near = listener.accept()[0]
        path.unlink()

        def outward():
            while data := near.recv(65536):
                guest.ask("push", number, base64.b64encode(data).decode())

        def inward():
            while data := guest.ask("pull", number)[1]:
                near.sendall(data)

        def quietly(action):
            try:
                action()
            except (OSError, group.Refused):
                pass
        for action in (outward, inward):
            threading.Thread(target=quietly, args=(action,), daemon=True).start()
        try:
            out, error = node.communicate(timeout=60)
        except subprocess.TimeoutExpired:
            node.kill()
            out, error = node.communicate()
        near.close()
        guest.ask("hang_up", number)
        return node.returncode if node.returncode >= 0 else 7, out, error

    def machine_create(self, plain, options, guest_words):
        point = self.find("point", options["--point"]) if "--point" in options else None
        if point and "--service" in options:
            raise group.Refused("--service cannot be used with --point")
        machine = super().machine_create(plain, options, guest_words)
        guest = self.running[machine["id"]]
        if point:
            if point.get("service"):
                machine["service"] = True
                if FAULT == "service-replaced" and machine["name"].endswith("-b"):  # as if init had started it again
                    guest.ask("outside", ["pkill", "-9", "-f", "parallax-agent service "], 5)
                    guest.ask("service")
                if FAULT == "detached" and machine["name"].endswith("-b"):
                    code, _, error = guest.ask("detach", "egress")
                    print(f"LAB detach: {code} {error.decode()}", flush=True)
                if FAULT != "no-hook":
                    self.told(guest, "Hook", b"\x08\x01")
        elif options.get("--service") == NAME:
            machine["service"] = True
            guest.ask("service")
            code, _, error = guest.ask("begin", guest_words, FAULT != "hidden")  # as machine.rs: services first
            if code:
                raise group.Refused("the command did not start: " + error.decode())
            self.told(guest, "Configure", field(1, b"null") + field(2, machine["id"].encode()))
        return machine

    def told(self, guest, method, message):
        code, _, error = self.call(guest, f"/virtax.init.Guest/{method}", message)
        print(f"LAB {method}: {code} {error.decode()}", flush=True)

    def machine_capture(self, plain, options, words):
        point = super().machine_capture(plain, options, words)
        point["service"] = "service" in self.find("machine", plain[0])
        return point


if __name__ == "__main__":
    if sys.argv[1] == "vx":
        words = sys.argv[2:]
        if words[:2] == ["machine", "call"]:
            words = [*words, base64.b64encode(sys.stdin.buffer.read()).decode()]
        sys.exit(group.vx(words))
    lab = Lab(*sys.argv[2:6])
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        lab.serve()
    finally:
        lab.close()
