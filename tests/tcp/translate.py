#!/usr/bin/env python3
"""Milestone 1 test helper: translate one inherited connection as soon as this machine is a fork.

Started in the original before the capture, so it is already running when a fork wakes. It sleeps on
the kernel's address events. An original's address never changes, so there it never acts. A test
helper for one connection, not the Parallax agent. Linux, Python 3 stdlib, nft and ip.
"""
import argparse
import json
import select
import socket
import subprocess
import time
from pathlib import Path

from tcp_proof import nic_address

RTMGRP_IPV4_IFADDR = 0x10
FIELDS = ("self_old", "self_new", "self_port", "peer_old", "peer_new", "peer_port")


def rules(plan):
    """Replaces the whole table at once. Matches one connection exactly; newer ones pass by."""
    return """table ip parallax
delete table ip parallax
table ip parallax {{
  chain incoming {{
    type filter hook prerouting priority -300; policy accept;
    ip saddr {peer_new} ip daddr {self_new} tcp sport {peer_port} tcp dport {self_port} \
counter ip saddr set {peer_old} ip daddr set {self_old}
  }}
  chain outgoing {{
    type filter hook postrouting priority 100; policy accept;
    ip saddr {self_old} ip daddr {peer_old} tcp sport {self_port} tcp dport {peer_port} \
counter ip saddr set {self_new} ip daddr set {peer_new}
  }}
}}
""".format(**plan)


def guard(plan):
    """Loaded before the capture. Until this fork translates, a peer that already does must get
    silence: the kernel would answer a packet of an unknown connection with a reset."""
    return """table ip parallax
delete table ip parallax
table ip parallax {{
  chain incoming {{
    type filter hook prerouting priority -300; policy accept;
    ip saddr {peer_new} ip daddr {self_new} tcp sport {peer_port} tcp dport {self_port} counter drop
  }}
}}
""".format(**plan)


def log(event, **fields):
    print(json.dumps(dict(event=event, t=time.time(), mono=time.monotonic(), **fields)),
          flush=True)


def run(command, text=None):
    subprocess.run(command, input=text, text=True, check=True, timeout=10)


def wait_for(address, look, events, patience=0.25):
    """Returns once `look()` is `address`; an event wakes it, and a lost one costs `patience`."""
    changed = None
    while (now := look()) != address:
        if select.select([events], [], [], patience)[0]:
            events.recv(65536)
            changed = changed or time.monotonic()
    return now, changed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plan", type=Path, help="JSON object: " + ", ".join(FIELDS))
    parser.add_argument("--iface", default="eth0")
    args = parser.parse_args()
    plan = json.loads(args.plan.read_text())
    if set(plan) != set(FIELDS):
        parser.error("the plan needs exactly: " + ", ".join(FIELDS))
    look = lambda: nic_address(args.iface)
    if look() != plan["self_old"]:
        parser.error(f"this machine is at {look()}, not at the plan's {plan['self_old']}")
    with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, socket.NETLINK_ROUTE) as events:
        events.bind((0, RTMGRP_IPV4_IFADDR))
        run(["nft", "-f", "-"], guard(plan))
        log("armed", **plan)
        _, changed = wait_for(plan["self_new"], look, events)
        seen = time.monotonic()
        # Rules first: once the old address is back, the old sockets can send again.
        run(["nft", "-f", "-"], rules(plan))
        run(["ip", "addr", "add", plan["self_old"] + "/32", "dev", "lo"])
        done = time.monotonic()
        log("translated", address=look(), after_first_event=done - (changed or seen),
            after_address=done - seen)


if __name__ == "__main__":
    main()
