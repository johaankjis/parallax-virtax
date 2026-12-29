# Parallax

**Fork your infrastructure, not just your code.**

Parallax is distributed infrastructure branching powered by [Virtax](https://github.com/boxd-sh/virtax). It creates an isolated fork of a running group of microVMs, carrying over memory, disks, and supported internal IPv4 TCP connections. The originals resume after the group is captured. Use the fork to try a risky change against live application state, then discard it.

> **20 consecutive live forks** of a four-machine PostgreSQL workload, with **14 mandatory checks per fork**. Median pause **880 ms**. Median time to a verified fork **9.38 s**.
>
> One Google Cloud VM, one worker, nested virtualization and light load. The slower first fork is included. [Results](#results) · [Limits](#limits)

## Evaluate Parallax

1. **Watch the demo and verify the recorded evidence.**
   [Watch the narrated demonstration](https://youtu.be/4ZEwghzp9MM). [Watch the masked terminal replay](showcase/#video), rendered from a genuine live CLI session. Open [`showcase/dashboard/index.html`](showcase/dashboard/index.html) locally to replay the previously recorded benchmark. From the repository root, run `python3 docs/evidence/verify.py` to recompute the [published results](#results) from the sanitized evidence.
2. **Run the offline coordinator and CLI regressions.** With Node.js 24, run `(cd cli && npm ci && npm run check && npm test)` from the repository root. The real coordinator and CLI run against a simulated cluster. See the [offline quick start](#without-virtax-the-test-suite) for prerequisites and the optional local PostgreSQL tests.
3. **Run a live fork on your own Virtax test cluster.** Follow the [Virtax quick start](#with-virtax) to build and register the guest agent, create or select disposable guests, and run the standalone CLI with your cluster's API address and credentials. The [live CLI report](docs/command-live.md) records the workflow exercised against real microVMs.

The [archived benchmark runner](cli/bench/live.ts) documents how the original sessions were run. Its test-inventory safeguards are specific to those sessions and the published runner contains synthetic inventory identifiers. Use the evidence verifier to reproduce the published figures and the standalone CLI to evaluate live forking on a separate cluster.

## Why branch running infrastructure?

Branching source code is easy. Reproducing the live state of an interconnected system is harder. A database backup brings back data, but an experiment may also depend on process memory, warm caches, open TCP sessions and replication in progress. Independent machine snapshots leave coordination and changed network addresses to the application or operator.

PostgreSQL demonstrates the workflow with a primary, two replicas and a client. The coordinator works at the machine and network level. Its scope is defined by the [supported topology](#limits).

| Git | Parallax |
|---|---|
| Repository | A group of machines |
| `git branch` | `parallax fork pg --name try-migration` |
| A branch does not touch `main` | A fork has its own machines, disks and network |
| `git branch -D` | `parallax remove try-migration` |

There is no merge: a fork is a place to try something, learn from it, and throw it away.

## How it works

```mermaid
flowchart TB
    CLI["parallax CLI"] --> CO["Coordinator (TypeScript)<br/>plan, journal, recovery"]
    CO -->|"Virtax TypeScript SDK"| API["Virtax control plane"]
    API --> ORIG
    API --> FORK
    subgraph ORIG["Original network A"]
        ORIG_CLIENT["client"] -->|"Two TCP connections"| ORIG_PRIMARY["pg-1 primary"]
        ORIG_REPLICA_2["pg-2 replica"] -->|"Replication TCP"| ORIG_PRIMARY
        ORIG_REPLICA_3["pg-3 replica"] -->|"Replication TCP"| ORIG_PRIMARY
    end
    subgraph FORK["Fork network B"]
        FORK_CLIENT["client"] -->|"Two inherited TCP connections"| FORK_PRIMARY["pg-1 primary"]
        FORK_REPLICA_2["pg-2 replica"] -->|"Inherited replication TCP"| FORK_PRIMARY
        FORK_REPLICA_3["pg-3 replica"] -->|"Inherited replication TCP"| FORK_PRIMARY
    end
    ORIG ==>|"pause all, capture all, resume all"| FORK
```

The TypeScript coordinator orchestrates the group through Virtax’s machine pause, capture, restore and guest-service lifecycle primitives. Inside each guest, the Rust agent and eBPF classifiers translate supported inherited TCP connections to the fork’s new network addresses without modifying PostgreSQL.

1. **Plan.** Make a private network and choose the fork's addresses before anything is paused.
2. **Arm.** The agent in each original closes a gate for TCP between members and lists the open connections. The coordinator checks that both ends agree.
3. **Capture.** Pause *all* originals, capture *all*, then resume all and open their gates. Each machine is captured while the full group is paused.
4. **Create.** Start the forks from the captured points, with copied disks, on their own network.
5. **Activate.** PostgreSQL in the fork still believes in the old addresses. The agent keeps them on the inside and translates inherited connections, and only those, to the new addresses on the wire.
   New connections use the new addresses untouched.
6. **Check**, then hand the fork over. If a step fails, the originals come first.

## Built on Virtax

Virtax supplies the machine and guest-service primitives. Parallax coordinates those primitives and maintains connection continuity across the fork:

| Virtax feature | What Parallax does with it |
|---|---|
| **Machine lifecycle** | `pause` and `resume` over the whole group, with every answer journalled; `stop` and `remove` for forks |
| **State capture** | `capture` makes a *point* of each paused machine: memory, processors, devices and disks |
| **Forking** | `disk.copy` and `image.point` with `machine.create` start a machine from its point, on a new network with a planned address and `egress: false` |
| **TypeScript SDK** | Every request to the cluster goes through [`cli/src/cloud.ts`](cli/src/cloud.ts), the only coordinator file that uses the SDK |
| **Guest services** | The agent is an OCI image that Virtax runs in each machine. The coordinator calls its `Arm`, `Status` and `Release` through `machine.service(...).unary(...)`: no SSH, no open port |
| **Lifecycle hooks** | `after-start-from-point` tells the agent that it woke up in a fork, which makes it refuse requests meant for originals. Being ready is reported separately, because a hook can arrive before the agent is active |

**Who does what:**

| Virtax, already there | Parallax, new here |
|---|---|
| Pausing, capturing and starting **one** machine from a point | A capture of a **group** while all of it is paused, with the originals always put first |
| Copy-on-write disks, private networks, name service | Address plan, one network per fork, removal of exactly what a fork made |
| New addresses for forked machines | Inherited TCP connections that survive the new addresses (Rust and eBPF) |
| Running guest services, delivering hooks, forwarding calls | The agent itself: gate, connection discovery, translation, watchdog |
| Answers to single requests | A crash-safe journal, recovery, and honest reports of what cannot be known |

## The demonstration

Four machines: `pg-1` (PostgreSQL 17 primary), `pg-2` and `pg-3` (streaming replicas), and `client`, which writes ten rows a second through one connection and holds a second one open. For each fork:

* **The four established internal IPv4 TCP connections survived.** Both replication and both client connections keep their server process, client port and `backend_start`, in the fork *and* in the original.
* **A destructive migration stays in the fork.** There, 50 rows are rewritten and the table is dropped, on all three servers. The original keeps the table, with the same checksum.
* **The branches are apart.** Rows written to one never show up in the other. The fork cannot reach the originals or the internet.
* **The original goes on working,** with no missing or repeated row and nothing that the client had an answer for lost.
* **Cleanup removes the fork resources.** The runner compares inventory after removing the machines, disks, points and network.

## Results

Live, 2026-12-28, Virtax 0.1.19: **20 attempts, 20 successes in a row**, 14 mandatory checks each. All 20 are in the figures.

[**See these forks replayed**](showcase/): a page without server or network that draws the recorded evidence. Clone or download the repository and open `showcase/dashboard/index.html`.

| Milliseconds | Median | Mean | p95 | Maximum |
|---|---:|---:|---:|---:|
| **Originals paused** | **880** | 1,090 | 1,412 | 4,681 |
| Command to fork active | 4,784 | 5,030 | 5,571 | 8,669 |
| **Command to checked, healthy fork** | **9,384** | 9,614 | 10,086 | 13,516 |
| Removal | 1,067 | 1,082 | 1,188 | 1,243 |

The **first fork** had the longest pause, the longest time to activation, and the longest time to a checked, healthy fork. Its capture took 4.3 s instead of about 0.5 s. An earlier session showed the same slowdown, and the cause is still unknown. Fork 18 had the longest removal time at 1,243 ms. The benchmark ran on one Google Cloud n2-standard-4 VM with one worker, nested virtualization, and light load.
The p95 is the nearest rank, the second largest of 20.

An earlier session failed while setting up, before any fork, because of a mistake in our test runner. It is [on record](docs/milestone-2.md#the-three-sessions) with the two that passed.

**Check it yourself**, with Python alone: `python3 docs/evidence/verify.py` works out these figures from the [sanitized events](docs/evidence/). More: [full report, method and limits](docs/milestone-2.md).

## Quick start

### Without Virtax: the test suite

Run from the repository root with Node.js 24. Dependency installation uses the npm registry. The offline regressions require no Virtax cluster, credentials, or Git history.

```bash
(cd cli && npm ci && npm run check && npm test)
```

The tests run the real coordinator and the real `parallax` command against a simulated cluster. With PostgreSQL 17, on Debian 12 amd64:

```bash
bash demo/offline-postgres.sh "$PWD/pg"                                    # from the root: pinned packages, unpacked, not installed
(cd cli && npm run test:postgres)
```

### With Virtax

**You need** Node.js 24, the `vx` command, and your own Virtax **0.1.19** x86-64 test cluster with permission to edit `cluster.toml`. Use your cluster’s API address and key. A fork pauses its originals.

**1. Build the agent image** with Rust 1.88.0 (target `x86_64-unknown-linux-musl`), clang/LLVM 14 and Python 3.11. [Pinned toolchain](agent/toolchain.lock) · [details](docs/phase-2b-service.md#build-and-package-offline)

```bash
cargo fetch --locked --manifest-path agent/Cargo.toml
agent/oci/build.sh /tmp/parallax-build /tmp/parallax-agent.oci.tar         # prints the digests
```

**2. Register it** as a guest service. On a single-server test cluster, place the OCI archive and registry helper on the worker, then run `python3 agent/oci/serve.py /tmp/parallax-agent.oci.tar 5000` there in a separate terminal. This serves the image on that worker’s loopback. Replace `DIGEST` with the image manifest digest printed by the build or registry helper. Add this to `cluster.toml` and apply it with `virtax-install up` using the [Virtax installation instructions](https://docs.virtax.dev/setup/install/one-server). Stop or hibernate existing guests before the worker restart. For a separate registry, use an image reference the worker can reach.

```toml
[[cluster.guest_services]]
name = "parallax-agent"
image = "127.0.0.1:5000/parallax/agent@sha256:DIGEST"
command = ["/bin/parallax-agent", "service", "/run/parallax-agent"]
hooks = ["after-start-from-point"]
```

**3. Start disposable machines** with the service on an existing private test network. Use a compatible container image and substitute your own image reference, disk ID and network. Repeat with a unique name for each machine:

```bash
vx disk from-image IMAGE --name pg-1-boot        # prints the DISK
vx machine create DISK --name pg-1 --net eth0=NETWORK --known-as eth0=pg-1 --service parallax-agent
```

**4. Fork the group.** Run from the repository root with `VIRTAX_API` and `VIRTAX_API_KEY` set for your cluster. Use the names of your own guests in `--machines`. The four names below are examples. Set up any application workload before forking.

```bash
(cd cli && npm ci)

node cli/src/main.ts group create pg --machines pg-1,pg-2,pg-3,client
node cli/src/main.ts fork pg --name try-migration
node cli/src/main.ts status try-migration
node cli/src/main.ts remove try-migration
node cli/src/main.ts group remove pg
```

If a fork ends with status 2 or its process dies, read [when something goes wrong](docs/coordinator.md#when-something-goes-wrong) before anything else: an original may still be paused.

> **How far this path is tested.** The standalone `parallax` command drives the same coordinator and agent as the archived benchmark runner. It [forked the same PostgreSQL group live](docs/command-live.md) four times on 29 December: three forks passed all 13 checks made of them, and the fourth is the one in the video. `parallax recover` has been tested
> against a simulated cluster only. The agent's image was last built for the session of 25 December; all later sessions used it.
>
> **Expect the first fork of a group to be slow:** its originals were paused for 4.7 seconds, and the later ones for 0.8 to 0.9.

## Limits

**Parallax is a prototype.** The 29 live forks demonstrate behavior on one small VM under light load. Reliability under production conditions remains unmeasured.

**Configured group size.** The coordinator accepts groups of 2 to 64 machines. The supported topology uses container-image guests with one network device each, all on the same IPv4 network and running the Parallax agent. Connection preservation covers supported internal IPv4 TCP connections.

**Live validation.** The largest group validated live had four machines.

* **The originals do pause.** During that time the group does not answer.
* **Connections to anything outside the group are not carried over.** No forks of forks.
* **Nobody else may pause or change the group meanwhile.** Virtax has no way to own a pause, so this is assumed, not enforced.
* **If the coordinator dies while machines are paused, an operator has to resume them.** This and all other recovery is tested in simulation only: no live fork failed.
* **Not tested:** a packet lost in transit at the moment of capture, several workers, control-plane outages, heavy load, bare metal.
* **A fork has copies of every secret** that the originals hold in memory and on disk.
* Some memory on the worker was still in use after the sessions, for a reason [not found](docs/milestone-2.md#resources-session-b).

## Repository

| | |
|---|---|
| [`cli/`](cli) | Coordinator, `parallax` command, simulated cluster, fault tests, live runner |
| [`agent/`](agent) | Guest service in Rust, [`ebpf/`](agent/ebpf) programs, OCI packaging |
| [`demo/postgres/`](demo/postgres) | The four-machine cluster, its workload and the checks |
| [`bench/`](bench) | Counting, evidence and reports |
| [`tests/`](tests) | TCP continuity, group and guest-service experiments, with offline regression fixtures |
| [`showcase/`](showcase) | The replay of the live forks, the live test of the command, and how the video is made |
| [`docs/`](docs) | [Operation](docs/coordinator.md) · [coordinator contract](docs/coordinator-contract.md) · [agent interface](docs/agent-interface.md) · [Milestone 2](docs/milestone-2.md) |

## Earlier work

Taking a consistent snapshot of several machines is an old idea, and we do not claim it: VNsnap (Purdue), Emulab's transparent checkpoints (Utah), HotSnap (LISA 2013) and fenced clones in VMware vCloud Director came
before, and Antithesis branches timelines for testing. What is new here is narrow: live forks of a group of machines on Virtax, with their TCP connections.

Parallax development began on December 24, 2026, for the Virtax holiday hackathon. This public repository is a sanitized snapshot of the private development history. Parallax was written with the help of AI coding agents (Claude, Codex and Gemini).

## License

This repository has parts under different licenses:

| Part | License |
|---|---|
| Everything that is not named below | [MIT](LICENSE) |
| The eBPF programs in [`agent/ebpf/`](agent/ebpf) | GPL-2.0-only |
| Two sections of [`agent/src/service.rs`](agent/src/service.rs), 76 lines, adapted from Virtax | Virtax's terms: PolyForm Noncommercial 1.0.0 with the Virtax Small Company Exception |
| Message definitions and a small test helper that follow Virtax's | Apache-2.0 |

The agent needs those two sections, so using it as a whole means keeping to Virtax's terms too. [Exact lines, sources and notices](THIRD_PARTY.md).

Virtax and its SDK are made by Azin Tech Operating Company B.V.; the SDK is Apache-2.0, and the platform has [its own terms](https://github.com/boxd-sh/virtax/blob/v0.1.19/LICENSE). PostgreSQL is downloaded for the
demonstration, not included. Parallax is not affiliated with any of them.
