# Phase 2B.2: live validation of the registered service

**Accepted December 25, 2026**: one group fork of two guests on one worker, through the registered service. The four-machine
PostgreSQL milestone is still open. Every further live run needs its own approval. The runner never registers or changes the
service or the cluster.

## Accepted live run, 2026-12-25

- Implementation commit `d1899b9466dde7e8cc3e25a4a98e08a1ae45c02f`
- Runner SHA-256 `deda0d486940122cf56c1715205168ac4b6c6ac37cdaa6d559ba005c09ff7030`
- Agent SHA-256 `aab2bfabdaab4649595e673b98b7b985811343d68708e9e1b3bee9bdd9fa2955`
- Image manifest `sha256:e799656bf5cbfd5bd56b71324e6e35daf53db6c101d2e224bf62e102f8b303ef`
- Evidence manifest SHA-256 `e28bf3f231328f9441a36c20a2b17ec0db1178d96df218a8390bf483aef41fff`

MAIN, SERVICE and CLEAN-UP passed, 68 checks in all. Judging a copy of the saved evidence again gave the same result.

One run, Virtax 0.1.19 under nested virtualization, by the runner's clock through the SSH tunnel:

| | Seconds |
|---|---|
| Whole run | 64 |
| Gates closed: from asking to arm until both originals were released | 5.0 |
| Originals paused: from asking to pause until both had resumed | 1.9 |
| of which both points becoming ready | 1.4 |
| From asking for the forks until both ran | 0.5 |
| until both agents were active with an advancing sequence | 1.6 |
| until 40 challenged messages on the inherited connection | 12.7 |
| First message after activation, by the fork's own clock | 0.43 |
| Longest silence on the connection, original and fork | 5.3 and 6.3 |

The 12.7 s include the refusals tested on the forks (2.8 s) and 40 messages at five a second.

What it does not show: reliability (it is one run), more than one connection or two guests through the service, PostgreSQL, a
data packet lost in transit at the capture, long holds, and anything without nested virtualization. That the registry was stopped
is the operator's statement; the tunnel does not reach it.

### Before the run: the gate

The private operations harness ran around the approved runner. It is **not part of commit d1899b9** nor of the runner digest:
it was written outside the repository on the day and added afterwards.

| File | | SHA-256 as used live |
|---|---|---|
| `gate.py` | Read-only checks before and after | `6e2b55e36d0f524b9b6482fb91a265a2e3b318f36b21d125036f1f82558e9f3b` |
| `maintenance.py` | Helpers of the registration window, used by the gate | `0a6cbe3558e8afe276fdec31e3cb7a2d172cd9bdfdda2aa6e3e2b0d873fb6e12` |
| `watch.py` | Listens to the consoles and phases of the run's machines | `9ce18ff0a95c64f59c68c62e122151530a1a5695bd8915d065a51044717d892e` |
| `live.sh` | Gate, then one run, never a second | `61b63166565b68188ec060af27efd050bc53fe74e67af51838b3b4315f9ebcf1` |

`gate.py` and `watch.py` are byte for byte the ones used. `maintenance.py` differs in where it finds `tests/group`, `live.sh` in
taking the approved versions as arguments.

The gate stopped twice before it passed. Both times the fault was in the gate, and nothing had been created:

1. `phase2b2-gate-before-20261225T224855Z`: it asked two commands one after the other for their mount namespaces and got the same
   number twice. The number of a namespace that has ended can be given again. It now compares two commands that run at the same time.
2. `phase2b2-gate-before-20261225T224945Z`: it timed them with `date +%N`, which that guest's BusyBox does not have. It now reads
   `/proc/uptime`.

`phase2b2-gate-before-20261225T225041Z` passed. The private operations tests cover both.

## First live run, 2026-12-25: INCONCLUSIVE

Commit 236c6ad, runner `0f4b15d43c016fa0a3b01d5ef6e4c6f61a4609759b44210b543c459404a9f01d`, evidence
`phase2b2-live-20261225T201544Z`, manifest `2fdd7674acd5faf0eb95095d589774b11dead4840a9182ffdb5e2f4d4686807b`. It ended after 35 s,
before Arm: the runner could not see the service's process (see [below](#seeing-the-service)). Clean-up was complete. The verdict stands.

## Experiment

Two disposable guests of 512 MiB, one busy TCP connection, one capture, one fork of both. Everything
goes through `vx machine call`; the runner copies no agent into a guest.

## What has to hold

| | |
|---|---|
| Service | Configured for its machine and idle; runs the approved binary; worker is its child and runs the same one |
| Attachments | Before Arm the kernel runs nothing on `eth0`. Armed, and again in the fork, it runs one classifier in each direction, and they are the ones the worker holds. In the fork the links, programs, load times, tags and maps are those from before the capture |
| Arm | Gate closed on both, both ends list the connection. The same plan again changes nothing. A changed plan, a second generation and an unknown generation are refused and change nothing |
| Capture | Begins at most 30 s after arming, because each gate opens by itself after 60 s. Both gates still closed after resume |
| Originals | Released through the service, worker ended with 0, connection undisturbed |
| Forks | Same service and worker processes and the same attachments as before the capture; hook seen; active on the planned address; sequence advances. Release and Arm are refused |
| Connection | Same socket, no message missing, no handshake or reset, every packet translated. **First message within 45 s of activation, and 40 challenged messages within 45 s of asking for the forks** |
| Afterwards | A fresh connection by name; the gateway resolved from the new address before it |
| Clean-up | Milestone 0 unchanged, nothing of the run left |

The last limit includes the refusals on the forks and the collection before the challenge. In two emulated rehearsals that took 25 and
27 s; Phase 2B.1 needed 10.5 s live, without the refusals.

A failed control, or evidence that cannot be read, makes a section INCONCLUSIVE, never PASS.

## Seeing the service

Virtax 0.1.19 runs a guest service in the process namespace of its init, and the machine's own command in another, which every
`vx machine exec` joins (`guest/init/src/spawn.rs`: `command`, `join`). So a command in the guest does not see the service. That
stopped the first live run. Virtax has no documented call that tells a service's process.

The command's `/proc` is mounted over the init's, which is still there underneath. `probe.py` gives itself mounts of its own, takes
the upper `/proc` away and goes on only if `NSpid` shows that the one below belongs to the namespace around its own. It needs
`CAP_SYS_ADMIN`, which `vx machine exec` has. Nothing changes for any other process. The PIDs are then the init's, as in its log line
`a guest service runs ... pid=`. If this fails the run stops before Arm: a service out of sight is not reported as absent.

Beside that, and without any `/proc`, `probe.py` asks the kernel what runs on `eth0` (`BPF_PROG_QUERY`). That does
not depend on finding the right process, shows any other program there, and tells by load time and tag a program loaded again.

Recorded but not judged: the installed file under `/virtax/services`, its digest and whether the service runs that very file. In the
accepted run it did, in both originals.

This rests on how 0.1.19 mounts `/proc`, not on a documented interface. Another Virtax version has to be checked again.

## Rehearsal

```bash
python3 -m unittest discover -s tests/service
tests/service/lab/run.sh WORKDIR AGENT EVIDENCE        # WORKDIR as for agent/tests/kernel/run.sh; needs node
```

The first uses a fake `vx` and simulated evidence. The second runs the real service binary in emulated guests that are
paused, saved and started again, with real gRPC. Its results are not live results. On 2026-12-25 a run without a fault passed all
three sections in 83 s, with the gates closed for 19 s. A missing hook, a service that crashed after Arm, another binary, a missing
registration, a refused capture, a wrong fork address, SIGTERM after arming and SIGKILL with the guests paused (then `recover`) each kept the
run from passing. Each time the clean-up left nothing of the run and Milestone 0's stand-ins unchanged.

One later run without a fault failed: the stand-in took a restored guest's late answer to a request from before the capture for the
answer to a new one. With that corrected in the stand-in, five runs in a row passed all sections, and the SIGKILL case
recovered again.

The rehearsal found three faults in the first version of the runner that the fake had hidden: process records read at the
wrong level, which would have stopped every live run; a gate counter read where the agent never updates it; and refusal checks that kept the gates
closed for 26 s.

Since the live run the emulated guests keep the machine's command in namespaces of its own, as Virtax does. The runner of
236c6ad then stops there just as it did live. Further faults: `service-replaced`, `detached` and `hidden` (see `lab/stand_in.py`).

The rehearsal of d1899b9 (`phase2b2-namespace.bAX2`): three runs without a fault passed, eleven faults and interruptions each kept a
run from passing. Run one or two at a time: with four at once the emulated guests were so slow that the 30 s limit on the closed gate
stopped the runs, rightly. In one of seven runs of `group_scenario` the emulated guest's kernel died with `Oops: int3` in
`__dev_queue_xmit`, code that attaching a classifier rewrites. It fits QEMU's
[stale code between emulated processors](https://gitlab.com/qemu-project/qemu/-/work_items/4669), which KVM does not have, but the
cause is not proven. No live run has shown it.

Not covered by either: Virtax's own init, image store, hook delivery and timing, the service's capabilities in a Virtax
guest, KVM and checksum offload.

A lost data packet in transit at the capture remains untested. This run does not complete Milestone 2, which needs
20 consecutive successful forks of the four-machine PostgreSQL group.
