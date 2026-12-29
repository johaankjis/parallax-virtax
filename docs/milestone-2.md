# Milestone 2: accepted

**A group of four machines with PostgreSQL was forked live 20 times in a row, with its open connections.** Accepted by the owner on 2026-12-28.

| | |
|---|---|
| Commit that ran, unchanged, in both passing sessions | `6539dd6515ec67fa803e690e7bdefc38e13e05cf`, local tag `parallax-m2-accepted` |
| Asked for | 20 consecutive successes in at most 40 attempts |
| Got | 20 attempts, 20 successes, longest streak 20 |
| Failed forks, re-arms, resets, recoveries | 0, 0, 0, 0 |
| Where | One Google Cloud n2-standard-4 (4 vCPU, 16 GiB), Virtax 0.1.19 (`f4b34be023851dd2`), one worker, a pool of 64 GiB, **nested virtualization** |

The commit with this page came after the sessions and changes documents only. How a session works and what makes a fork count is in [phase-2b3-live.md](phase-2b3-live.md) and in the
[contract](coordinator-contract.md#counting-for-milestone-2).

## The three sessions

| | Session A, first | Session A, second | Session B |
|---|---|---|---|
| Result | **NOT PASSED** | PASS | PASS |
| Commit | `5721cb6` | `6539dd6` | `6539dd6` |
| UTC | 2026-12-27, 23:47:44 to 23:53:47 | 2026-12-28, 00:57:57 to 00:59:19 | 2026-12-28, 01:08:21 to 01:13:26 |
| Attempts, successes | 0, 0 | 3, 3 | 20, 20 |
| Goal | 3 in a row | 3 in a row | 20 in a row |
| Re-arms, resets, recoveries | none; no fork was begun | 0, 0, 0 | 0, 0, 0 |
| Milestone 0 and the inventory after it | as before | as before | as before |

**The first session A failed because of the runner.** It left the arguments of the machines' command empty, Virtax filled them from the image, and the machines ran `sleep infinity postgres`,
which ends at once ([details](phase-2b3-live.md#session-a-2026-12-27-not-passed)). It is not counted as an attempt that passed, nor left out. `6539dd6` corrects the runner and its simulated
cluster; the coordinator, the agent, the criteria and the time limits are those of `5721cb6`. Each session was approved and run once.

## What was verified in each fork

All 14 mandatory checks passed in each of the 20 attempts of session B and the 3 of the second session A. "Both sides" are the originals and the fork.

| Promise | Checks | Seen in every attempt |
|---|---|---|
| TCP connections go on | `replication-fork`, `replication-original`, `client-fork`, `client-original` | Two replication and two client connections, on both sides with the same PostgreSQL process, client port and `backend_start` as before the fork; the client's two processes are the same. The originals kept the same four through the whole session. In session B 80 of 80 connections were carried into the forks |
| Replication | the first two above, `progress-fork`, `progress-original` | Both replicas stream on both sides, and replay what was written after the fork |
| Data integrity | `rows-fork`, `rows-original` | Rows numbered from 1 without a gap, a repeat or a wrong value on all three servers; none that the client had an answer for is missing. The originals went from 11 to 2,376 rows in session B |
| Destructive migration stays in the fork | `destructive-migration` | In the fork 50 rows rewritten and the table dropped, on all three servers; in the originals the 50 rows and their checksum as before |
| Branches are apart | `divergence`, `isolation` | Each branch has only its own marks. From the fork the four original addresses and 1.1.1.1 were not reached, while connections within the fork worked |
| The original goes on working | `rows-original`, `client-original`, `progress-original` | The writer went on through its one connection after every fork |
| New connections in the fork | `fresh-connection` | `pg-1` by name leads to the fork's own address |
| Order and evidence | `coordinator-evidence`, `evidence-association` | All gates closed before the first pause, all paused before the first capture, all points ready before the first resume; every record is of its attempt |

**Cleanup**, which counts as well: 13 things made and 13 removed per fork, the inventory the same after each, and nothing left or in doubt after the session.

A script that has no code of the runner or the judge (`phase2b3-watch-B/analyse.py`) read the raw observations again. It came to the same result for all 23 attempts, and found the faults
that were put into copies of the evidence: a gap in the rows, a reached original, a missing file.

## Benchmark: session B

Milliseconds, all 20 forks, none left out. **Under nested virtualization**, with ten rows written per second.

| | Mean | Median | p95 | Maximum | Minimum |
|---|---:|---:|---:|---:|---:|
| Originals paused | 1,090 | 880 | 1,412 | 4,681 | 769 |
| Capture, within the pause | 705 | 516 | 564 | 4,337 | 487 |
| Command to fork active | 5,030 | 4,784 | 5,571 | 8,669 | 4,612 |
| Command to fork checked | 9,614 | 9,384 | 10,086 | 13,516 | 9,200 |
| Removal of the fork | 1,082 | 1,067 | 1,188 | 1,243 | 962 |

**The first fork is slower**, and it is in the figures: its capture took 4,337 ms, and the others 487 to 564. That makes its pause 4,681 ms, and the others 769 to 1,412. The second session A had
the same (4,453 ms, then 522 and 510). Why was not looked into. Whoever forks a group once should expect the first figure, not the median. From fork 2 to fork 20 no time grew.

| Fork | Paused | Capture | Active | Checked | Removal |
|---:|---:|---:|---:|---:|---:|
| 1 | 4,681 | 4,337 | 8,669 | 13,516 | 1,095 |
| 2 | 938 | 516 | 4,877 | 9,456 | 1,111 |
| 3 | 825 | 516 | 4,774 | 9,393 | 1,153 |
| 4 | 907 | 534 | 4,777 | 9,425 | 962 |
| 5 | 844 | 492 | 4,756 | 9,243 | 1,169 |
| 6 | 881 | 522 | 4,669 | 9,217 | 1,053 |
| 7 | 890 | 517 | 4,891 | 9,452 | 1,030 |
| 8 | 974 | 538 | 4,964 | 9,465 | 1,060 |
| 9 | 822 | 507 | 4,932 | 9,376 | 1,087 |
| 10 | 826 | 487 | 4,774 | 9,375 | 1,022 |
| 11 | 938 | 498 | 4,870 | 9,471 | 1,033 |
| 12 | 860 | 488 | 4,790 | 9,349 | 1,188 |
| 13 | 885 | 519 | 4,687 | 9,200 | 1,061 |
| 14 | 876 | 512 | 4,725 | 9,361 | 1,094 |
| 15 | 795 | 503 | 4,747 | 9,333 | 1,073 |
| 16 | 1,412 | 521 | 5,571 | 10,086 | 1,110 |
| 17 | 769 | 522 | 4,612 | 9,328 | 1,038 |
| 18 | 1,011 | 564 | 4,966 | 9,507 | 1,243 |
| 19 | 781 | 504 | 4,708 | 9,260 | 1,044 |
| 20 | 880 | 506 | 4,850 | 9,472 | 1,018 |

**How it was measured.** The figures were worked out again, before this page was written, from the journals of the forks (`coordinator/evidence/op-…/events.jsonl`), which have for each request when its answer came
and how long it took; no figure that the runner had worked out went in. The coordinator's own figures differ by at most 1.1 ms, and for the capture, which it starts a little earlier, by 7 to
16 ms. Both come from the same clock, the monotonic one of the coordinator's process, so this checks the arithmetic, not the clock. The requests went from
another place through an SSH tunnel, and that way is in every figure.

* **Paused:** from sending the first pause to the first look that finds the last original running. It is an upper bound for the pause of each machine.
* **Capture:** from sending the first request for a point to the last point ready.
* **Active:** from the start of the operation to all four agents active in the fork.
* **Checked:** the same start, to the end of the eight checks in the fork. About 4.6 s of it are the checks, much of that waiting for blocked addresses to time out.
* **Removal:** from the start of the removal to the inventory read after it.
* **Median:** the mean of the 10th and 11th value. **p95:** nearest rank, `ceil(0.95 × n)`: of 20 values the 19th, that is the second largest. With 20 forks it says little about rare cases.

## Resources: session B

A recorder outside the runner read the worker every five seconds, and the pool every second (469 readings, none failed, at most 1.2 s apart).

| | Before | Extreme | Three minutes after |
|---|---:|---:|---:|
| Memory in use on the worker, of 15.6 GiB, page cache not counted | 2.07 GiB | 3.76 GiB | **2.70 GiB** |
| Memory given to machines | 4.0 GiB | 9.0 GiB | 4.0 GiB |
| Free in the pool | 62.31 GiB | 48.00 GiB | 62.31 GiB |

* **Storage is given back in part after each fork, and in full at the end.** Most forks (14 of the 18 that can be compared) left 0.75 GiB less free than the one before, after their removal; around forks 9
  and 16 Virtax gave some back by itself. When the originals were removed, all of it was free again within a second. A long series on the same originals therefore needs room: Virtax keeps 32 GiB of
  this pool back, and below that the writes of disks that exist wait. What holds the space was not established.
* **Some memory was not given back, and this is not explained.** It was 1.19 GiB before the second session A, 2.07 before session B and 2.70 after it, each time with only the two machines of
  Milestone 0 there. Within session B it rose in steps (3.33, from fork 9 on 3.72, from fork 16 on 3.76), not with each fork, and
  at the same two forks as Virtax gave back room in the pool. Whether it is a leak, and whose, these runs cannot say.
* **Processor use was not measured.** The SDK 0.1.19 does not give it.
* The session was to end if less than 42 GiB of the pool were free. The least was 48.00.

## What this does not show

**Assumed, not verified**
* A trusted operator and machines that are not compromised. The evidence shows faults, losses and later changes; it is no proof against somebody who makes it up.
* That nobody else pauses, resumes or changes the group. Virtax has no pause that belongs to someone and no request with a condition; `--exclusive` asserts this and enforces nothing.
* The latencies on real hardware, and with a real load.

**Not tried live**
* Recovery. Nothing failed, so putting originals right, the one repeated resume, re-arming, `attention` and the operator's `clean` did not happen in these sessions; they have been tried against
  simulated clusters. What did run live after a failure is the cleaning, after the set-up of the first session A. A coordinator that dies while machines are paused needs an operator, by design.
* A data packet that is lost on its way at the moment of the capture.
* An outage of the control plane, a request that arrives after its caller gave it up, more than one worker, long holds, more than ten rows a second, other groups or databases.
* Whether a blocked address is blocked by the fork's network or by the agent: the two are not told apart.
* A baseline: the same PostgreSQL group in one machine, forked by Virtax alone.

**Not for production.** 23 forks on one small worker, with a light load, are a demonstration. They support no figure for reliability beyond themselves.

## Tests, and what is left open

Run on `6539dd6` before the sessions: the type check; 84 and 418 tests and 15 sweeps of the coordinator and its harness; 18 with a real PostgreSQL 17; 33, 50, 5 and 58 in Python; no failure.
**The Rust and eBPF suites were not run again:** there is no toolchain for them where this was made. `agent/` and `tests/` are the same as in the accepted Phase 2B.2 (`f5f8808`).

The independent review of `6539dd6` (Gemini 4 Neon) accepted it with three minor findings. They are left as they are:

1. No test in the repository starts a machine the way Virtax does, stopped at first. It was tried in a copy, and both passing sessions went that way.
2. The simulated cluster fails the old runner a little later than Virtax did; only one of its cases hangs like the first session A.
3. The [audit table](phase-2b3-live.md#the-setting-up-held-against-the-source-and-the-image) says that all tools but `chown` were rehearsed. `timeout` and `/dev/tcp` were tried by hand, not in that rehearsal.

M2, M3, M4 and M6 of the [earlier review](phase-2b3-live.md#known-and-not-blocking) are open too. None of the seven lets a failed fork count.

## Evidence

Kept outside Git in `parallax-evidence/`, each directory with its `MANIFEST.sha256`. All were verified on 2026-12-28 before this page was committed. This is the SHA-256 of each manifest:

| Directory | |
|---|---|
| `phase2b3-live-A-20261227T234744Z`: first session A, not passed | `b8a23fde40b3a112215c185e99ae7a8ec78b25ac31d84f6016e975336580d431` |
| `phase2b3-watch-A`: its recorder | `c27be752584eff2899d790b7f7daf7a3c219356ff1755469d391c8f084c6262f` |
| `phase2b3-live-A-20261228T005757Z`: second session A | `921ae28c84402068ca1d23c4143c785ec3f19c5228637d7dd70fb59540a09ab0` |
| `phase2b3-watch-A2`: its recorder | `f343eb6147c28f84c5aabd55ef80b5bb91cb287916c1bc214dcabfdf1f0edd96` |
| `phase2b3-live-B-20261228T010821Z`: session B | `3710a012b8c815700ac4106f5c9352df1c3ba316bb328062adcd7736a47a0361` |
| `phase2b3-watch-B`: its recorder, the storage guard, the analysis | `2cd9cecab56fbfce630edf43dd55c68c3c39d24f3edae74df027295c3e7a48a9` |

The read-only gates before and after each session are in `phase2b3-gate-*`, the regression runs in `phase2b3-prelive-6539dd6-20261228`, the review in `phase2b3-review-6539dd6-20261228`, and the script behind
the benchmark in `phase2b3-milestone2-20261228`.
