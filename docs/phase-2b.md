# Phase 2B — groups of guests with many inherited connections

Phase 2B.1 passed live on December 25, 2026. One fork of three Virtax guests
preserved six busy TCP connections and passed all five acceptance sections.
The [live record](phase-2b-live.md) includes the earlier inconclusive run.
Milestone 2 requires 20 consecutive four-machine PostgreSQL group forks.

## 2B.1, group agent

`parallax-agent group DIRECTORY`, in agent/src/group.rs and agent/ebpf/group.c. The accepted
single-connection mode, its classifier translate.c, the nft helper translate.py and the
Milestone 1 verifiers are unchanged and still tested. The coordinator's side is in
[agent-interface.md](agent-interface.md).

**Discovery.** The programs are attached with the gate closed first. No TCP segment between
members passes from then on, so a connection cannot open or close unseen before the capture.
Then /proc/net/tcp and tcp6 are read until two readings agree. A connection is inherited if it
is ESTABLISHED from the member's old address to another member's. Dual-stack sockets, which
Linux lists in tcp6 with mapped addresses, and connections still in an accept queue count.

**Translation.** One hash map holds two entries per connection, keyed by the peer's old address
for sending and its new address for receiving, with both ports. This keeps the same client
port to two peers, several connections to one peer, and connections in both directions apart.

| Traffic in an active fork | Result |
|---|---|
| Old addresses, inherited connection | Translated, `tx` |
| New addresses, arriving, inherited connection | Translated back, `rx` |
| New addresses, no inherited connection | Passes, `fresh` |
| SYN on an inherited tuple, or a program that took its port | Dropped, `collisions` |
| Any other use of an old address | Dropped, `unplanned` |

The kernel would hand an inherited connection's port to a new one, because their local
addresses differ. The agent therefore adds these ports to ip_local_reserved_ports and reads
the setting back. When an inherited socket is gone, its entries are removed and its tuple is free.

**Kept from Phase 2A.** The arp_announce correction and its readback, activation only on the
planned address of the same interface, gate readback, and a closed gate on failure in a fork.

**Checked before arming.** iproute2 is present and both settings can be written. In a fork it
would be too late to find out.

**New failure handling.** An original always gets its network back: when it is released, when
arming fails, when the agent fails, and after max_gate_seconds without an answer. A failed
write of status.json does not stop traffic.

## Local tests

```bash
cargo test --locked --offline --manifest-path agent/Cargo.toml --target x86_64-unknown-linux-musl
python3 agent/tests/packets_test.py && python3 agent/tests/group_test.py
python3 -m unittest discover -s tests/tcp
agent/tests/kernel/run.sh WORKDIR AGENT PHASE_2A_AGENT_BEFORE_THE_ARP_FIX
ONLY=block_scenario agent/tests/kernel/run.sh WORKDIR AGENT      # about ten minutes
```

The last one boots an emulated 6.18.71 kernel. group_scenario.py runs three guests with eleven
connections: two peers sharing a client port, a dual-stack server, one connection waiting to be
accepted, traffic running through the restore. It also covers an unanswered gate, release and
re-arming, a failed original, a used directory, port reservation, a tuple collision, use of the
original's address, a guest without iproute2, a reset connection whose tuple is used again, and a fork that fails while
the others go on. The worker is a stand-in. The address change is made in place, so
capture, fork, separate originals, checksum offload and Virtax's own timing are not covered.

### Results on 2026-12-24, before the repair below

Agent SHA-256 8b24435e3bef3bcef11215ea409ce0e31a331d9c4325c2025b22342aa88d36c0: 18 Rust,
13 packet and 50 TCP and diagnostic tests pass. In the emulated VM all 53 group checks and the
Phase 2A scenario pass. All ten busy connections of the group advanced after the restore
without a new socket or a gap, and the eleventh was accepted and carried its queued data.

Earlier runs of the group scenario failed one or two checks, each time through the test. The
test server kept a finished connection half closed until its next one arrived, so the agent
rightly reported FIN_WAIT2 where TIME_WAIT was expected. One total was a packet ahead of the
connections' sum, because they are read one after the other under traffic. The test now allows
that, and requires equality once the gate is closed. The agent was not changed for either.

### The eight-second defect, and its repair

The agent above ended connections it was meant to protect. If a gate stayed closed for 8 seconds,
applications in the **original** got ETIMEDOUT, although the watchdog opened the gate as planned.
The live run of 2026-12-24 held its gates for 3.5 seconds and did not meet it.

**Cause.** The gate refused departing segments. TCP sees that as a local failure and not as a loss.
If the refused segment was the first attempt to send some data, TCP keeps the data as never sent,
enters the state it uses for a closed window ("persist"), tries twice a second and gives up after
tcp_retries2 = 15 tries. With tcp_retries2 = 30 the same connections ended after 15 seconds. An
equally long outage in the network, without an agent, ended none. The applications had no timeout
and the agents were alive. Connections that were already retransmitting survived, because TCP
limits those by elapsed time.

**Repair, in agent/ebpf/group.c.** While the gate is closed, a first attempt, a pure ACK or a probe
is handed to a device that does not exist: the kernel frees it and tells TCP that it was sent. So is
a SYN, whose tries TCP also counts: connect() in an original failed after 5 seconds. Only a
retransmission on an open connection is still refused. TCP then repeats it every half second without backing off, and
traffic goes on at once when the gate opens. Making everything look lost would also have kept the
connections, but they took up to 31 seconds to move again after 30 seconds. The gate still lets
nothing through, and the watchdog is unchanged.

The kernel's source (6.18) agrees with each step. A refused segment comes back to TCP as
NET_XMIT_DROP. tcp_send_probe0 then counts every try, half a second apart, and tcp_probe_timer gives up
at tcp_retries2. For a SYN, tcp_write_timeout counts tries too. For a retransmission on an open
connection it compares elapsed time, and tcp_retransmit_timer repeats a refused one after half a second
without backing off. A redirect to a device that does not exist is freed in skb_do_redirect and reported
as sent.

Only a stream socket's state is compared. The kernel sends its own replies (a reset for a
connection it does not have) through a raw socket of protocol TCP, which bpf_tcp_sock alone would
take for a connection and read beyond its end.

block_scenario.py holds five busy connections, a one-way stream and a stream whose receiver has
closed its window. It does so for 12, 30 and 60 seconds each, ended by a release and by the watchdog,
and for 60 seconds before a fork. After every one, all connections move again on their own sockets and
without a gap. A connect() begun in an original while the gate is closed succeeds after it opens. In a
fork it fails about ten seconds after activation and never leaves the guest: it is not inherited and
carries an original's address. Watchdogs above 60 seconds are in that test's configuration only.

`ARGS=--long` holds the gate for 300 seconds, the longest watchdog the agent accepts, and takes about
eight minutes. A connect() begun then times out, as it does after about 130 seconds without an answer
in any network.

### Results on 2026-12-24, after the repair

Agent SHA-256 b3989c273e6d5fc3318318d5a9427fbbad27c0947eeaa60d5676fb73ccb6581e, in the emulated VM.
The agent of the live run (8b24435e, built again from a8464f5 with the same checksum) lost connections
7.4 seconds into a closed gate, and 15.3 seconds with tcp_retries2 = 30. With the repaired agent no
established connection ended in any case: 12, 30 and 60 seconds by release and by watchdog, 60 seconds
before a fork, and 300 seconds by watchdog. Every connection moved again 0.4 to 0.8 seconds after the
gate opened; after a 30 second outage in the network without an agent the busy ones took 24 to 26.
A connect() begun during the block was made 12.5, 37 and 69 seconds after its start, as after the
outage (37), and timed out after 134 seconds in the 300 second case. 18 Rust, 14 packet and 50 TCP and
diagnostic tests, the Phase 2A scenario and all 53 group checks pass.

The single-connection mode of Phase 2A refuses segments in the same way and is left as accepted. Do not
hold its gate for more than a few seconds.

## 2B.2, registered guest service

See the [service integration](phase-2b-service.md) for the offline implementation,
coordinator protocol, artifact build, and approval requirements for a live smoke test.

## Blockers and open risks

* **Registering a service changes the cluster.** Everything under [cluster] is part of each
  node's configuration. On one server `virtax-install up` refuses while machines run, so the
  Milestone 0 machines would have to be stopped or hibernated. Without `version = "0.1.19"` in
  [release] the same run would also upgrade Virtax.
* **The image has to be in a registry the worker can reach.** That is a publication and needs
  a decision.
* The capture must fit in max_gate_seconds, for which four guests have not been measured.
* A receiver that opens its window while the gate is closed cannot tell its sender. The sender
  finds out with its next probe, which can take about as long again as the gate was closed.
* Recovery of a data packet lost in transit at capture remains untested.
  The accepted live run covers short gates under nested virtualization.
* A connection that is opening or closing at the capture is lost. PostgreSQL clients that
  connect during a capture would see it.
* Not supported: IPv6 on the wire, UDP between members, more than one interface, connections to
  outside the group, forking a fork again, more than 4096 connections or 64 members per guest.
