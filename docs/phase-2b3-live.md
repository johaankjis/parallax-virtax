# Phase 2B.3: bounded live sessions

**Status: done. Session B passed on 2026-12-28 with 20 consecutive forks, and [Milestone 2 is accepted](milestone-2.md).** [The first session A did not pass](#session-a-2026-12-27-not-passed); the
second one did, with the commit of session B, `6539dd6`. What follows is the procedure as it was approved and run; its estimates were written before the sessions.
The runner is `cli/bench/live.ts`; its approval is that of one exact commit.

## What a session does

1. **Two checks before anything is made,** and the first deviation ends the session with nothing made:
   * **The checkout,** by `run` only, before it connects: `HEAD` is the approved commit, the working tree is clean, the installed SDK is 0.1.19, and the accepted evidence of
     phases 2B.1 and 2B.2 is unchanged (its manifests, and every file against them).
   * **The cluster gate, read-only:** Virtax build `f4b34be023851dd2`; one worker, serving, 10 GiB of its memory unused, 42 GiB of the pool free; the registered service with
     the accepted image digest, command and hook; exactly the machines, disks, point and network of Milestone 0, both its machines found and running.
2. **Makes,** each thing written down before it is asked for, as a fork's are, in the journal `session/operations/op-….json`: a network, a disk from `postgres:17` (17.12, pinned by digest, read by the worker from Docker Hub) with three copies, and four machines: `pg-1`
   1 GiB, `pg-2`, `pg-3` and `client` 512 MiB, one CPU each, no way out, with the guest service `parallax-agent`.
3. **PostgreSQL:** a primary, two streaming replicas, a client that writes ten rows a second through one connection and holds a second one open. The password is
   made for the session, stays in the guests and is in no evidence.
4. **Attempts**, one after another on the same originals: observe, fork all four, check the fork, remove it, compare the inventory, check the originals. In the fork a table is dropped and
   all rows are rewritten.
5. **Cleaning:** every original resumed and released, forks removed, then what the session's journal names removed, by the same code as for a fork, then the inventory and the Milestone 0 machines compared with before.
6. **The evidence once more:** every attempt is judged again from its files as they are now, the first like the last; nothing may be gone, changed or added since it was recorded, and there may be
   no attempt or fork without a record ([contract](coordinator-contract.md#reliability-evidence)). A few seconds; it asks nothing of the cluster. Then checksums over all evidence.

It changes nothing about the service, the cluster, Milestone 0 or the firewall.

| | Session A | Session B |
|---|---|---|
| Purpose | Does it work at all with PostgreSQL and four machines | 20 in a row |
| Goal | 3 consecutive forks | 20 consecutive forks |
| Attempts at most | 3 | 40 |
| A failure that was put right | Ends the session | Sets the count to zero and is published; the next attempt follows |
| Anything left unclear (`attention`) | Ends the session | Ends the session |
| Time for making and setting up | 8 min | 8 min |
| No new attempt after | 8 min of attempts | 40 min of attempts |
| The attempt under way then is ended after | 2 min more | 2 min more |
| Expected, with cleaning | 10 min | 30 min |
| At worst, if putting right and cleaning each need all their time | about 46 min | about 78 min |

Connecting is given up after 30 s, before anything is made. No machine is asked for and no fork goes forward after 18 and 50 minutes. A request that is under way then is waited for, for up to
its own ten seconds, and what it makes is removed. What follows is not cut short, because it makes the originals run: up to five minutes each for ending the attempt,
recovering it, noting what is not known, looking once more and removing the session's machines, and some two minutes of checks: 27 minutes. A `clean` run after status 2 can take
as long as that again, without the first five.

The expected times are estimates from the two-guest run; four guests have not been measured. Session B needs session A passed, with the same commit or a newly approved one.

**Room on the worker,** an n2-standard-4, from what it said in the accepted sessions (`worker.json` in the evidence); it is read again by the gate:

| | Memory |
|---|---|
| Total | 15.6 GiB |
| In use with only Milestone 0 there, highest seen | 2.1 GiB |
| Milestone 0, if both guests came to use all of their 2 GiB | up to 4 GiB more |
| Four originals: 1 GiB and three of 512 MiB | 2.5 GiB |
| Four forks, the same | 2.5 GiB |
| One GiB for what runs a machine besides its memory; not measured for eight | 1 GiB |
| Left over at the worst | 3.5 GiB |

The gate asks for 10 GiB unused: the four rows from the growth of Milestone 0 to the machines' own GiB. Only one fork exists at a time. The pool: 62.4 GiB of 64 free when last read, and the gate asks for
42: 32 stay reserved, 10 are for four PostgreSQL disks, their copies, and 2.5 GiB of memory in the points of each fork. After the accepted sessions the pool was as free as
before. It is not measured how soon a removed point's space is free again: if that lagged behind over a long session B, a capture would be refused, and that attempt fail.
**Processors:** eight guests of one CPU and Milestone 0's four share four, so twelve on four. The earlier sessions had ten. PostgreSQL's load is small, but this makes waits longer, and is a
reason for time limits to be reached that is not a fault of the coordinator.

## Runner and recovery

The benchmark runner in `cli/bench/live.ts` records the procedure, including its inventory gate and resource limits. The published copy contains synthetic inventory identifiers and cannot pass the original cluster gate. For public setup and operator recovery, see the [quick start](../README.md#quick-start) and [coordinator guide](coordinator.md#when-something-goes-wrong).

If a request never answered, the attempt ends as `attention`. A later inventory comparison cannot rule out a delayed side effect. Recovery keeps unanswered operations visible and requires explicit adoption before removal of resources whose ownership was never confirmed.

## What has to hold, for a fork to count

| | |
|---|---|
| Fork | `complete` through the coordinator: gates closed on all before the first pause, all paused before the first capture, all points ready before the first resume. Judged after the removal from the coordinator's own events, journal and agent reports |
| Replication | Both replicas still stream over the same server process, start time and client port, and the same receiver process, in the fork and in the originals |
| Client | Same connection, no missing or repeated acknowledged row, every acknowledged row is in the database. It has written **after the first look** at the fork, and again after the first look at the originals once the fork was removed |
| Progress | A mark written after the fork reaches both replicas in each branch |
| Divergence | A row of one branch is not in the other; the table dropped in the fork is unchanged in the originals |
| Fresh | A new connection to `pg-1` by name works in the fork |
| Isolation | From the fork, the internet and each of the four originals' addresses, written down before the fork, give no answer at all, while a control from each asking member connects. The client asks for the three servers and `pg-2` for the client, because a guest answers at its own old address itself. A refusal counts as reached. Each probe is kept with the exit status and the first line it ended with, and its outcome has to be what that ending means |
| Afterwards | Removal complete, inventory as before, originals pass the same checks |

Missing evidence is a failure, and so is evidence that is of another attempt or contradicts itself: what each reading said is judged, not only that there was one, and what one
record says is held against the others: the agents' reports from step to step, when each request began against the answers it waits for, each probe's outcome against what it
ended with, the rows and the positions in the log within one look and from look to look, and the addresses that the carried connections come from
([contract](coordinator-contract.md#reliability-evidence)). Every check in the table has to be there by name. Neither session passes with something left, or in doubt: `passed` in `verdict.json` needs the goal met, no
error, a cleaning with nothing to say, evidence that passes once more at the end, the session's own records as they were when the attempts began, every attempt under the session's name
and of its four machines, and a manifest that has every file as its attempt recorded it. Re-arming before the pause is allowed twice per fork, only for a connection that was opening, and each is
published; where the note of an attempt's operation is lost, its re-arms are published as not known, never as none. No attempt is left out: one that the runner did not survive is recorded as failed.

**The session's own records.** `versions.json`, `before.json`, `session.json`, `machines.json`, the group's file and the events of making the four machines are written before the first
fork. When the attempts begin, the length and the SHA-256 of each go into `setup.json`; one that is not there ends the session before any fork. At the end they have to be what they were,
the session's events in the part that was there. The verdict is written, then the manifest, which reads every file last. Then the session looks once more: if a file of an attempt is
not in the manifest and on disk as the attempt recorded it, or one was added; if `attempts.jsonl` no longer has the attempts that were written; if a sealed record is no longer what it
was; or if one of `setup.json`, `session.json`, `before.json`, `machines.json`, `after.json`, `recovery.json`, `attempts.jsonl`, `summary.json`, `report.md`, `verdict.json` is not
there, the verdict is written again as not passed, and the manifest after it.

**What these checks are for.** A trusted operator and a machine that is not compromised are assumed. The checks find a fork or a cleaning that went wrong, evidence that was lost or never
written, records changed after they were recorded, mandatory records that are missing, and results that contradict each other. Evidence made up before it is recorded, or rewritten
together with its digests and seals, is not what they are for. Nothing of this bears on what is removed: the cleaning removes only what is the session's by the rules of the
[contract](coordinator-contract.md#what-is-the-operations-own), whatever the records say.

## Known, and not blocking

Found by the independent review of `bc8effb` and accepted by the owner as they are. None lets a failed fork count or removes what is not the session's.

* **M2.** In a removal, a thing that was already removed and is still listed is asked for again without the check for a twin. Only its own ID is asked for, never the twin's.
* **M3.** The mark that the fork's check writes into the originals has to be on both original replicas at the first look after the removal, and nothing waits for it. Many seconds lie
  between. A replica that lags for that long makes a good fork fail, which sets the count to zero.
* **M4.** If the disk fails while several originals are resumed at once, the journal on disk may leave one that is still paused out of `paused`. The operation still ends as `attention` and names it, and
  recovery looks at the machines, not at that list alone.
* **M6.** `report.md` shows `0` and `None.` in two places for the re-arms of an attempt whose note was lost. Its summary, `summary.json` and `attempts.jsonl` say that they are not known.

## Session A, 2026-12-27: NOT PASSED

Commit `5721cb6`, evidence `phase2b3-live-A-20261227T234744Z`, manifest `b8a23fde40b3a112215c185e99ae7a8ec78b25ac31d84f6016e975336580d431`. No fork was attempted. The four machines
started and went off within seconds; the runner asked their services for six minutes, then removed everything. Milestone 0 was as before.

The runner asked for `command: ["sleep", "infinity"], args: []`. Virtax puts the image's `Cmd` in the place of empty arguments, whether they were left out or said to be empty
(`filled` in `cluster/src/apply.rs`, 0.1.19), so the machines ran `sleep infinity postgres`, which ends with 1 at once, and a machine goes off with its command. The cluster's record of
the machines shows that command and `stopped`; what the command wrote could not be read any more. Now it is `sleep` with `infinity` as its argument, and the setting up ends at once if
the cluster has a machine run anything else, or if one is off. The simulated cluster has the image's real configuration and the same rule; the old runner fails its ordinary test there.

## Session A again and session B, 2026-12-28: PASS

Commit `6539dd6`, both. Session A: 3 of 3, evidence `phase2b3-live-A-20261228T005757Z`. Session B: 20 of 20, evidence `phase2b3-live-B-20261228T010821Z`. No re-arm, no reset, no recovery; Milestone 0 as
before. Results, times, resources and what stays open: [milestone-2.md](milestone-2.md).

## The setting up, held against the source and the image

Read on 2026-12-28: Virtax `v0.1.19` (`bf8e61e60e770c839b10fc7e5bd153cf838e2e04`), the SDK 0.1.19, and linux/amd64 of the pinned index
(`sha256:6114b760ee2297b648beb51c25a7beb32c5096e4a7c20d9f74191a58f6206934`), every layer against its digest.
"Rehearsed": the set-up, the workload, one look, a new connection, the migration and the replay ran here once with the image's own PostgreSQL, bash and tools, and the settings of the session.

| Assumed | Verified by | |
|---|---|---|
| Empty `args` or `command` are filled from the image; user, stop signal and working directory only if not given | source, live record | was wrong, corrected |
| A guest goes off when its command ends, and the cluster then wants it stopped | source, live record | holds. `ended` was not filled in |
| `postgres`, `initdb`, `pg_ctl`, `pg_basebackup`, `psql` in `/usr/lib/postgresql/17/bin`, 17.12 | image, rehearsed | holds |
| `bash` with `/dev/tcp`, `setsid`, `stdbuf`, `mkfifo`, `timeout`, `grep`, `sed`, `awk` (mawk), `tail`, `tr`, `chown` | image, all but `chown` rehearsed | holds |
| The image's entry point is not used: `initdb` is run by the set-up, in a directory of its own, not in `PGDATA` | code, rehearsed | holds |
| User `postgres` (999) with its group, found by name; its home exists | image, source of the guest's init | holds |
| An `exec` without a user is root, whatever the machine's user is | source, SDK | holds |
| `/var/lib/parallax-pg` can be made by root and is on the disk; `/run` and `/tmp` are in memory and empty, and nothing is expected there | source | holds; the making as root is not rehearsed |
| `/dev/shm` is there, half of the memory, for `dynamic_shared_memory_type = posix`; the kernel has System V memory, futexes, epoll | source, kernel configuration | holds |
| `LANG=en_US.utf8`, `PGDATA`, `PG_MAJOR` come with every `exec`; `--locale=C`, `-D` and full paths go before them | source, rehearsed | holds |
| The end of the command ends an `exec`, not the end of its output; what it started goes on in the process namespace of `sleep` | source, rehearsed with a stand-in for `exec` | holds. `sleep` does not reap: a client that dies stays as a zombie, and `kill -0` still finds it. The rows show it |
| `pg-1` is found by name: `resolv.conf` is written by the guest's init, the worker answers names of the network also without a way out; the machine's own name in `/etc/hosts` is another | source, Phase 2B.2 live | holds for two guests of another image |
| `pg_hba.conf` has the originals' addresses and the forks' range, which is the coordinator's `POOL`; a password is asked for everywhere but on the socket | code, rehearsed on loopback | holds |
| Replicas: base backup and streaming with a slot each, `standby.signal`, `primary_conninfo` by name | rehearsed, by address | holds |
| A disk made from an image has at least 10 GiB | source, earlier live disks | holds |

**Only a live session can show** (written before the second session A; the two sessions have shown it since): that four guests of this image start, stay up and carry the service together; that glibc's resolver finds `pg-1`, in the originals and in a fork; that PostgreSQL
runs in 512 MiB and 1 GiB there, and how long the setting up takes with nested virtualization (18 s here); and all that comes after it: pausing four guests, carrying four
connections, what a capture does to PostgreSQL, the isolation, the removal and how soon its space is free.

## What it will not show

A lost data packet at the capture, recovery through an outage of the control plane, a request that arrives after its caller gave it up, more than one worker, long holds,
load beyond ten rows a second, or speed without nested virtualization. Evidence is SQL and agent reports, not packet captures: a blocked address is
blocked by the fork's network and the agent together, and the two are not told apart.
