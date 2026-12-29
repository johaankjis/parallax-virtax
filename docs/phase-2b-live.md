# Phase 2B.1 live validation: three guests, one group fork

**Accepted December 25, 2026.** This validates one group fork of three guests
on one worker. The four-machine PostgreSQL reliability milestone is still open.
Every additional live run requires separate approval.

`tests/group/live_group.py` is the runner and the judge. The judge uses saved evidence only.

## Accepted live run, 2026-12-25

- Implementation commit `bf18291f180aa626ddc126a1d936146e7ae0099c`
- Agent SHA-256 `b3989c273e6d5fc3318318d5a9427fbbad27c0947eeaa60d5676fb73ccb6581e`
- Runner SHA-256 `e37e4d04b2c3bc3943124a91f2da2e50562583298df042ddd7b6e0d344ebbd06`
- Evidence manifest SHA-256 `333fb9638d9e551d064e5d40a9fe49663f80c3fb4ad9f0828cba90ae4b85158b`

MAIN, PENDING-ACCEPT, COLLISION, ISOLATION and CLEAN-UP passed. All six busy
connections retained their socket identity and byte continuity. All fork agents
retained process identity and ingress/egress attachments. Originals resumed,
released their gates and kept talking. Cleanup preserved the Milestone 0 inventory.

The one Virtax 0.1.19 run took 90 seconds under nested virtualization. The hold
lasted about 3.7 seconds and the watchdog did not expire. Long watchdog holds
have local coverage. A data packet lost in transit at capture remains untested.

## First live run, 2026-12-24: INCONCLUSIVE

Commit a8464f5, agent 8b24435e. All six inherited connections, the pending one, the collision, the isolation
and the clean-up passed. Two checks had no evidence: on a and b the runner recorded the agent's
identity in the moment before the new process had become the agent, did not recognise it afterwards
and therefore did not read its attachments. The verdict stands; that run is not counted as a PASS.

Changed since then:

* The identity is recorded once program and arguments of the process are the agent's in two readings, within 10 s. Identity,
  attachments and health are recorded and judged apart, so one doubt no longer costs the rest.
* Nothing is paused or captured until identity and one program in each direction are confirmed on all three guests.
* The agent no longer ends connections when a gate stays closed for 8 seconds, see
  [phase-2b.md](phase-2b.md). A slow capture is part of the rehearsal.

## Experiment

| Connection | From, to | Purpose |
|---|---|---|
| ab1, ac1 | a:40001 to b, a:40001 to c | One client port, two peers |
| ab2 | a to b | Second connection to one peer |
| bc1, cb1 | b to c, c to b | Both directions |
| ca1 | c to a | Every guest is client and server |
| pending | a to b | In the accept queue at the capture; reported apart |

1. Preflight: versions, digests, earlier evidence, resources. Nothing is created before it passes.
2. Three guests, a message every 0.2 s on each busy connection, at least 25 before the capture.
3. All agents arm. Stop unless identity and attachments are confirmed on every guest within 10 s, both ends list every connection and none is opening.
4. Pause all, capture all, resume all. The originals must still be armed; then they are released.
5. Fork all three on a separate private network. Traffic was never quiesced by the application.
6. A secret challenge for every server and connection in each branch. 40 answered messages wanted.
7. Record everything about the inherited connections, **before** any new connection.
8. One new connection by name beside each inherited one. Then, each apart: pending connection,
   collision on ab1's exact tuple, attempts across the two branches.
9. Resume and release the originals again, evidence from all six guests, removal.

## Acceptance

Exit status 0 needs PASS in all five sections. A failed control, or evidence that is missing,
gives INCONCLUSIVE and never PASS.

| Section | PASS requires |
|---|---|
| MAIN, discovery | On each guest the agent's list equals the kernel's socket table, inodes included; 12 ends of 6 busy connections and nothing else; both ends agree |
| MAIN, originals (control) | Released, gate removed, agent ended with 0; each connection keeps its socket and every message; no new accept |
| MAIN, inherited, for each connection | Same process, fd, inode, cookie and addresses at both ends; messages 1..n without gap; exact byte counts; at least 20 before the capture and 20 with both of its own branch's challenges |
| MAIN, packets, for each connection | Bytes continue across the capture at both ends; no SYN, FIN or RST; no untranslated packet |
| MAIN, recovery | First message of every connection within 45 s of activation, and 40 challenged messages everywhere within 45 s, by the runner's clock from the forks' start too |
| MAIN, agents | For each guest and each judged apart: the same process, the same ingress and egress attachment as before the capture, active without error; `rx` and `tx` above 0 for each connection; collisions, errors, unplanned and malformed 0; the sum over connections agrees with the total within 50 packets, as counters are read under traffic |
| MAIN, new connections | `fresh` 0 before them and above 0 after; exactly one accept each; no fault counted |
| MAIN, isolation | No fork packet has an original's address, no original's packet a fork's; after activation the gateway is asked for only from the new address |
| PENDING-ACCEPT | Discovered with inode 0; after a late accept all 10 lines arrive in order and come back, in both branches |
| COLLISION | The bind succeeds, the connection is refused, only a counts it, no server accepts it, all inherited connections go on |
| ISOLATION | Four attempts across the branches fail, nothing arrives, the forks' agents count theirs, connections go on in both branches |
| CLEAN-UP | Originals resumed, released and talking; nothing left; inventory of Milestone 0 identical; within 900 s |

## Resources

| | New | With the two Milestone 0 machines | Worker |
|---|---|---|---|
| Guests | 6 | 8 | |
| Memory | 3 GiB | 7 GiB | 15.6 GiB, 2 GiB kept free |
| Guest vCPUs | 6 | 10 | 4, so 2.5 guest vCPUs for each |

Also three disks from the image, three points, three disk copies and two networks. Preflight
stops if the peak is above these numbers, if less than 5 GiB of memory is unused, or if the pool
has less than 42 GiB free (it keeps 32 GiB for itself).

No service registration, cluster setting, upgrade, registry or new paid resource. The VM itself is
started and stopped by its owner and costs its usual rate while it runs.

## Time limit: 15 minutes

| Seconds | |
|---|---|
| 420 | None of the pending, collision and isolation steps starts later |
| 540 | No command of the experiment starts later |
| 660 | Recovery and evidence end |
| 870 | Clean-up ends |

## Reproducing the checks

The live procedure was specific to the test cluster. The group runner and its local test fixtures are under `tests/group/`.

## Rehearsal

```bash
python3 -m unittest discover -s tests/group
tests/group/lab/run.sh WORKDIR AGENT EVIDENCE          # WORKDIR as for agent/tests/kernel/run.sh
PARALLAX_GROUP_RUN=EVIDENCE/RUN python3 -m unittest discover -s tests/group
```

`lab/stand_in.py` answers the runner's `vx` commands with emulated guests that really are paused,
saved to a file and started again from it beside the originals. The unchanged runner thus goes through a real
memory snapshot and fork. The last command damages copies of a complete run and requires the judge
to notice each time.

`LAB_FAULT=late-exec` makes every agent another program for 1.5 s after its launch, which is what spoiled the first live
run. `LAB_FAULT=slow LAB_CAPTURE=25` keeps the gates closed for about 28 s; the first agent fails it.

Not covered: Virtax's own capture and disks, KVM, checksum offload, its timing and refusals. The
stand-in reproduces the `vx` output the runner reads, taken from earlier evidence.
