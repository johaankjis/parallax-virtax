# Milestone 1 live test

Historical first-session procedure for Virtax 0.1.19. The streaming attempt was inconclusive for in-flight data. See the [accepted final session](milestone-1-final-session.md).
Every `vx` command below was checked against the 0.1.19 argument parser, not against a cluster.

**Question:** does one established TCP connection between two machines carry on in a fork of both,
once the fork's addresses are translated inside each guest?

Two runs, each with a new pair of forks from the same source pair:

1. **Quiet.** The client is held with nothing in flight. Isolates "does the socket survive".
2. **Streaming.** Messages flow while the machines are paused. This is the brief's pass criterion.
   Before translation, it is also the negative control: the fork must make no progress.

### Two conditions, never mixed

This section replaces the run order in step 4, which translated the first run's forks directly.
Both conditions start idle, each from its own connection and its own pair of forks.

| Condition | Connection opened on | In the fork | What it can show |
|---|---|---|---|
| Default addressing | The network's own addresses | Nothing is changed | What virtax does by itself |
| Translated addressing | Stable addresses on loopback (`198.18.0.1`, `198.18.0.2`), translated from before the SYN | The mapping is replaced while the client is still held | Whether translation preserves a connection |

* A default fork that stalls says nothing against translation. Translating that same fork afterwards
  is **exploratory**, whatever the result.
* A pass with stable addresses covers connections opened that way. It does not show that a connection
  opened on ordinary network addresses can be translated after the fork, which is the brief's design.
* Verify translated runs with `verify-fork --stable`.
* The streaming run uses stable addresses too, and runs only if time remains after both idle runs.

## Known from the 0.1.19 source and docs

* `vx machine exec` runs as root unless the image or `--user` says otherwise. Init's exec path drops
  no capabilities, so nftables and loopback changes should be allowed. Step 2 checks this.
* On a fork, init removes only `eth0`'s addresses. It leaves loopback alone, so the old address put
  there should stay.
* The guest kernel has nftables for IPv4, and tc with eBPF. It has no nftables `netdev` family and
  no `INET_DIAG`, so `ss` may show less than usual.
* The rules below rewrite addresses without conntrack, matched on the old connection's exact
  addresses and ports. A connection opened after the fork does not match. This is what the eBPF
  program would do later.
* A point becomes ready while its machine is paused or running. It fails if the machine stops first.

## Historical procedure

The experiment compared an untranslated fork with a fork using translated addresses. It ran with a quiet connection and with traffic in flight. The untranslated fork served as the negative control. The published runners and TCP fixture retain the workload and checking logic. The cluster-specific operating procedure is retained privately.

[Final results and limitations](milestone-1-final-session.md)
