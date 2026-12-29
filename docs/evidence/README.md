# Evidence of the live forks

The two live sessions of 2026-12-28 that passed: session A, the second of that name, with 3 forks, and session B, with 20 in a row. Reported in [milestone-2.md](../milestone-2.md); both run by commit `6539dd6515ec67fa803e690e7bdefc38e13e05cf`.

```bash
python3 docs/evidence/verify.py     # works out the published times and results again
```

| File | |
|---|---|
| `session-a-events.csv`, `session-b-events.csv` | Every request and step of the forks and their removals: when its answer came (`ms`, from the start of the operation) and how long it took |
| `session-a-observations.json`, `session-b-observations.json` | For each fork, what PostgreSQL said in five readings, two in the fork and three in the originals: connections by process, port and start time, rows, positions in the log, the table that is dropped in the fork; the probes and the 14 checks. `ms` of a reading comes from the wall clock of the same process, set against the first event |
| `export.py` | How these files were made from the full evidence, and what was left out |

The first session A made no fork and did not pass; [why](../milestone-2.md#the-three-sessions). To look at all this: [the dashboard](../../showcase/).

**Sanitized.** Machine, disk and network IDs, addresses, and the requests' contents are left out; no value was changed. The full evidence is kept by the author under manifests with the SHA-256
`921ae28c84402068ca1d23c4143c785ec3f19c5228637d7dd70fb59540a09ab0` for session A and `3710a012b8c815700ac4106f5c9352df1c3ba316bb328062adcd7736a47a0361` for session B. These files show what was recorded and that the published figures follow from it. They cannot show who recorded it.

The timings are of one cloud VM with nested virtualization, taken by one monotonic clock in the coordinator.

**Which code ran.** If this repository was published without its earlier history, that commit is not in it. The original trees are below. The publication snapshot preserves the Rust agent, eBPF programs, production CLI and coordinator, PostgreSQL workload and judge, and evidence logic. The live-runner and test trees contain publication-only substitutions for cluster inventory and machine-local fixture paths.

| Directory | Git tree in `6539dd6` |
|---|---|
| `agent` | `d5b032fd6033aec0388f2cb05483bf6c2e839478` |
| `bench` | `8f886e92b5488072cf4be81c6e143e18404b626c` |
| `cli` | `3995eb4302a7cc40e06e4440ef791a2d40f4c8b4` |
| `demo` | `69b8e47bd86a4334565b26782cddac9987454f6c` |
| `tests` | `d93b50fabd3da43db08ad029fb6e8598642fbbaa` |
