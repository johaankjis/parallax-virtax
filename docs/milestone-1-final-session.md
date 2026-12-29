# Milestone 1: final live session

**Accepted December 24, 2026.** The live run used Virtax 0.1.19 and commit
`817b11a8eac2301c5a1d8a38a3bb5c486d589093` under nested virtualization.

Both ordinary runs and the unacknowledged-data run passed. All original controls continued.
The inherited sockets carried the next TCP bytes without a new handshake, FIN or RST.
Distinct challenges stayed within each branch and the new connection by name reached the
fork server. The 78 unacknowledged bytes had already reached the paused server's receive
queue. Recovery of a data packet lost in transit at capture remains untested.

Cleanup completed in the 178-second session. Both private evidence sets are retained outside
Git with their original manifests. The following describes the accepted procedure.
[Phase 2A](phase-2a.md) records the resulting design and the narrower comparison.

```bash
tests/tcp/live-final.sh all
```

The original runner used a clean checkout and checked the earlier session’s evidence. The copy in this repository substitutes synthetic values for the original cluster’s inventory. The command is recorded here for provenance.

## What the first session left open

| Question | First session | This session |
|---|---|---|
| Ordinary connection, translated after the fork (the brief's design) | Exploratory: the fork had already stalled | `ordinary-1`, repeated as `ordinary-2` |
| Data in flight at the capture | Inconclusive: the capture fell between two messages | `inflight-1`; `inflight-2` only if the first is inconclusive |

Order: `ordinary-1`, `inflight-1`, (`inflight-2`), `ordinary-2`, cleanup. A FAIL of `ordinary-1` ends
the session. Every run has a new connection, new points and new forks.

## Ordinary run

1. Open a connection on the machines' normal addresses. No loopback address, no translation.
2. Start the translator in both machines (below). Hold the client with nothing in flight.
3. Pause both, capture both, wait for both points, resume both. Start both forks at once.
4. Each fork translates itself. The runner confirms this in both forks **before** it releases the
   client.
5. Give all four machines different challenges, release, and collect logs, packets and kernel state.
6. Open a new connection by name inside the fork.

## In-flight run

The order of the pauses makes the condition, instead of luck:

1. Hold the client, then pause the **server**. It can no longer acknowledge anything.
2. Let the client go. It sends one message and waits.
3. In the client's machine, wait until its packets and its kernel's transmit queue agree on how many
   bytes are sent and unacknowledged. Save the kernel's record there. No agreement in 5 s: stop,
   resume, **inconclusive**.
4. Pause the client, and capture both. The forks are not held: TCP itself must deliver the message.

The proof does not rest on clock times. A fork inherits its original's packet capture and goes on
writing to it, so the records the two files share are exactly what had happened by the capture. The
unacknowledged bytes are read from that shared part, and must equal the kernel's record, which must
be identical in both machines.

This covers data from client to server. An acknowledgement or reply in flight is not covered.

## Fast translation

`tests/tcp/translate.py` is started in the originals, so it is already running when a fork wakes.

* The fork network gets its own range, so the fork's addresses are chosen before the capture, and
  each machine holds its plan in advance. Nothing has to cross the tunnel after the fork starts.
* It sleeps on the kernel's address events. When init gives the fork its planned address, it loads
  the rules and puts the old address on loopback. In an original the address never changes, so it
  never acts.
* **Guard.** If one fork translates first and sends, the other would see a packet of an unknown
  connection for a port it listens on, and answer with a reset that kills the connection. A rule
  loaded before the capture drops exactly that packet until the fork has translated.

It is a test helper for one connection. It is not the agent.

## Acceptance

| Result | Ordinary | In flight |
|---|---|---|
| **PASS** | All of the evidence below, and translation came before the release | The same, and in-flight data was established and then acknowledged in the fork |
| **FAIL** | A reset, close, new handshake, gap, repeat, silence, untranslated packet, or a new kernel socket | In-flight data was established, and then the same, or it was never acknowledged |
| **INCONCLUSIVE** | The original pair failed too, the translator did not act, or evidence is missing | The same, or in-flight data was **not** established |

Evidence that must agree:

* **Endpoint logs** (`tcp_proof.py verify-fork`): one kernel socket identity at each end, exact byte
  counts, challenges that no other branch has, and a new connection by name to the fork's server.
* **Packets** (`packets.py`): one handshake, before the capture. No SYN, FIN or RST after it. The
  fork's bytes follow the original's with no gap, and the messages on the wire are 1..n.
* **Control** (`verify-branch`): the original pair carried on.

`tests/tcp/live-final.sh judge RUN` repeats the judgement from saved evidence.

## Limits and safety

* No attempt starts after 9 minutes. The target is 15 minutes in all, with cleanup.
* Go only if the build is 0.1.19's, the worker serves, 4 GiB of memory is not in use and 10 GiB of
  pool is free. Peak: 4 test machines, 4 vCPUs and 2 GiB, beside Milestone 0's 4 vCPUs and 4 GiB.
* A failure while the originals are paused resumes them.
* Only recorded ids are removed. The end compares all machines, disks, points and networks with the
  start, and both Milestone 0 machines' full records. Everything made here is tagged `m1f`.
* All times are under nested virtualization.
