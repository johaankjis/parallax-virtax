# The `parallax` command, live

On 2026-12-29 the command itself forked a real group of four machines with PostgreSQL, in two sessions on commit `d4bf1e2`. Both passed, each at the first try, and each was the only one approved.
Until then all 23 live forks of the coordinator had been made by the [benchmark runner](milestone-2.md). These sessions show that the command works. They are not a new benchmark: the figures to quote are [those of session B](milestone-2.md).

| Fork | Made by | Originals paused | Active after | Checks |
|---|---|---:|---:|---|
| Smoke test, 1 | `parallax fork`, **first of its group** | 4,770 ms | 8.73 s | 13 of 13 |
| Smoke test, 2 | `parallax fork` | 858 ms | 4.73 s | 13 of 13 |
| Smoke test, 3 | Accepted runner | 919 ms | 4.76 s | 14 of 14 |
| Recording, 1 (not filmed) | `parallax fork`, **first of its group** | 4,695 ms | 8.66 s | 13 of 13 |
| Recording, 2 (**in the video**) | `parallax fork` | 813 ms | 4.65 s | What the video shows |
| Recording, 3 | Accepted runner | 898 ms | 4.72 s | 14 of 14 |

**The first fork of a group is slow,** in every session: the originals are paused for about 4.7 seconds, not 0.9. The fork in the video is the second of its group, and the video says so.

* The 13 checks are the 14 of the accepted runner without `coordinator-evidence`, which only the runner can judge. They cover the TCP connections, replication, rows, a destructive migration, and the isolation of the fork.
* The filmed fork was not judged by them. For it there is what PostgreSQL answered on camera: the same four connections, the table gone in the fork and whole in the original, the original's client still writing, and no TCP connection from the fork to the original.
* Used live: `group create`, `fork`, `list`, `status`, `remove`, `group remove`. **`recover` was not needed, so it is tested in simulation only.**
* After both sessions the cluster held what it had held before, compared item by item. The free pool never read less than 57 GiB; the limit was 42.
* One cloud VM, nested virtualization, light load.

**What is awkward about the command:** it says nothing while it forks; it needs about 1.6 seconds to start and connect, which the time it prints leaves out; `remove` names the operation and not the fork.

| Evidence, kept by the owner | SHA-256 of its manifest |
|---|---|
| `showcase-run-20261229T043319Z` | `4881a3bbff493b99d4ca1949dcf4d58b4704ad46efda3199e0bda9f4d89ecd95` |
| `showcase-stage-20261229T045608Z` | `f478caa1203bb82320358241a6cac08d17676a8ec961b71cf7a3ea76be002476` |
| `showcase-stage-20261229T045608Z-take-1`, the terminal's own record | `382e13bae349343e20b7903c125cea6e5defb24612c714d6835598d8a4cd051e` |
