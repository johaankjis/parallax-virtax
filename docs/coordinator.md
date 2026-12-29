# Running the coordinator

Forks a group of Virtax machines, with their memory, disks and the TCP connections between them. Written for Virtax 0.1.19.
[Contracts](coordinator-contract.md) · [guest service](phase-2b-service.md)

## Install

Node 24 or later. No build step, nothing global.

```bash
cd cli
npm ci              # exact versions from package-lock.json, install scripts off
npm run check       # types
npm test            # coordinator, faults, kills, evidence, command line, runners: about three minutes
```

The PostgreSQL tests run four real PostgreSQL 17 processes. They need the server's files, unpacked into a directory of your own, not installed (Debian 12, amd64):

```bash
bash demo/offline-postgres.sh DIRECTORY        # downloads pinned packages, checks their SHA-256, unpacks
export PARALLAX_PG_ROOT=DIRECTORY/root
cd cli && npm run test:postgres                 # about half a minute
```

The contract test compares the simulated agent with the real binary selected by `PARALLAX_AGENT_BINARY`. It reports a skip when the binary is missing or the account has CAP_NET_ADMIN.
The tests count disk syncs instead of waiting for them; `PARALLAX_TEST_FSYNC=1` makes them real.

The coordinator made 23 forks of four machines live, 20 of them [in a row](milestone-2.md), through the runner of the [live sessions](phase-2b3-live.md). The `parallax` command made [four more](command-live.md), and the runner two beside them. Everything about recovery below has been
tested against a simulated cluster only.

## Use

`VIRTAX_API` and `VIRTAX_API_KEY` are read from the environment, as `vx` does. The key is never written anywhere. Every member needs the guest
service `parallax-agent`, one network device with a private IPv4 address, and the same network.

```bash
alias parallax="node $PWD/src/main.ts"
parallax group create pg --machines pg-1,pg-2,pg-3,client
parallax fork pg --name try-migration
parallax list
parallax status try-migration
parallax remove try-migration
parallax recover
parallax acknowledge try-migration     # only after exit status 2 with NOT KNOWN lines, and with the report they name: see below
```

A fork has the original's names on a network of its own, other addresses, and no way to the internet. State and evidence are in
`~/.local/state/parallax` (`PARALLAX_STATE`). `PARALLAX_PROTECT` lists machine IDs that are never touched.

## When something goes wrong

A failed or cancelled fork first makes the originals run and opens their gates, then removes what it made. Exit status 1 says that this is done,
or that it failed before anything was asked of the originals.

**Exit status 2, a killed process, or a lost connection:** run `parallax recover`, from the same state directory. It can be run at any time, and
again. It opens the gates of the originals that run, and removes only what that operation made. It never continues a fork. **It does not resume originals that another run of
Parallax has paused:** if the process ended while they were paused, `recover` names them and leaves them, and you resume them, as below. Its output has two kinds of lines:

* `FAILED …`: something could not be put right. Read it, and run `parallax recover` again. If it says that something does not have its marks and its name, or is not where
  the operation put it, or that two things are both what one request would have made, it has left them alone: see whose they are, and remove by hand what is the fork's.
  An ID in the journal is no licence by itself: right before each removal the thing has to be, by all that the cluster says of it, what that request made, and the only such
  thing. A group's own network is never removed. If it says that something **has its marks, and no answer says that this
  operation made it**, a request had no answer and this is most likely what it made. Look at it; `parallax recover --adopt` then removes it, on your word. If it is somebody
  else's, take its tag and labels away. If it says that an original **is paused after its resume was clearly refused twice**, or that a resume was **not asked, because
  … could not be written**, that original is still paused and this run has stopped asking: running `recover` again reports it and leaves it. See what the cluster said, or
  make room in the state directory; then resume it as below.
* `NOT KNOWN …`: something cannot be known, and running `recover` again does not change that. Virtax cannot say what became of a request that got no answer, and such a
  request may still arrive at any time: a pause would then pause an original. This is also said after every process that died while the originals were paused or being
  resumed, because nobody knows what it asked last. Look at the originals (`vx machine list`); when they run, `parallax acknowledge FORK` ends the operation. Until then
  the group takes no other fork.

`NOT KNOWN original M (ID) is paused, and this run of parallax has no claim to that pause: …: it is not resumed` means what it says: the machine is paused, and only the run that
asked for a pause and had its answer may end it, once (once more only after the cluster's clear refusal, see the limits). It is most likely the pause of the run that ended. It may be somebody else's: a pause has no name on it, and what is on record may be out of date.
If nobody else pauses the
machines of this group, `parallax recover --exclusive` resumes it on your word; so does `vx machine resume ID`. Your word is all there is: nothing checks it, and nothing
keeps others from pausing. If it is wrong, somebody else's pause is undone. Use it only for groups that are yours alone.
`parallax acknowledge FORK REPORT` ends the operation with that machine as it is. The last line of the output that reported it names the `REPORT`. Without it, or if other machines are paused
by now, `acknowledge` closes nothing: it reports them, stays at status 2, and names the report to use once you have looked.

If `recover` says that it **cannot be seen whether a process has ended**, that process ran in another container or before a restart of this machine, or `/proc` cannot be
read. Nothing was touched. If you know that it has ended, `parallax recover --take-over`. A process that is seen to run is never taken from: end it first.

**If the control plane cannot be reached** while the originals are paused, nothing can resume them until it is back. Parallax keeps trying for five minutes and then ends with
status 2. No other process does this for you: once the cluster answers, resume them with `parallax recover --exclusive`, if nobody else pauses these machines, or `vx machine resume ID`, and then run `parallax recover`. The agent's watchdog opens the gate by itself 60 seconds after
arming, but a paused guest has no running clock, so it helps only once the guest runs.

**By hand**, for example without the state directory:

```bash
vx machine list                      # which are paused
vx machine resume ID                 # each original; its gate opens by itself within 60 s
vx machine list --tag parallax-op-…  # what is left of a fork; remove machines, disks, points, networks in this order
```

## Limits

* With four guests, under nested virtualization, the originals were paused for 0.9 s (median) and 4.7 s at most. During them the group does not answer.
* Availability during a fork depends on this one process, its host and its connection to the cluster. There is no second coordinator.
* **No recovery is unconditional.** Virtax 0.1.19 has no way to ask what became of a request, to take one back, or to see who paused a machine. A request that got no
  answer may arrive at any later time, and no waiting shows that it will not. Parallax therefore puts right everything it can at once, keeps the operation at `attention`
  with what it does not know, and ends it only on your `acknowledge`. A pause that arrives after that pauses an original until somebody runs `vx machine resume`; a resume
  that arrives late undoes a pause somebody else has made meanwhile. Neither can be prevented from outside the cluster.
* A run of Parallax resumes an original only if it has the cluster's answer to its own pause of it. From that answer until it has seen the machine run, a pause of that machine
  by somebody else is not told apart from its own and is undone with it. Do not pause the members of a group by hand while a fork of it is being made or recovered.
* A pause that the cluster took comes about a moment later, and the cluster refuses the resume of a machine that is not paused yet. A fork that is cancelled or fails in that
  moment therefore waits until the machine is paused, and resumes it then: a run may ask once. If the pause does not come about while there is time, the resume is asked all the
  same; if that is refused, the original is reported as it was seen, `running, wanted paused`, and is yours to resume once it is paused.
* **A resume is asked once.** If the cluster clearly refuses it, which shows that it did nothing, the run that paused the original reads it again and, if it is still paused,
  asks **one** more time, after it has written that into its journal. A second refusal is final. After a resume that got no answer, whether its time ran out, the connection was
  lost or the cluster could not say what became of it, nothing is asked again. Where nothing more is asked, the original stays paused, is reported, and is yours to resume. With
  `--exclusive` a paused original is asked again for as long as the recovery has time, on your word.
* **After a process died, or was killed, while the originals were paused, they stay paused until an operator resumes them,** with `recover --exclusive` or `vx machine resume`, and
  one `acknowledge` is needed before the group can be forked again. No later run resumes them by itself, also not where the journal shows that the pause was Parallax's own. The same
  holds for a resume that got no answer. An unattended service should not run on this.
* Nothing is resumed while the state directory cannot be written, and the run that found it so does not try again when it can be written: without `--exclusive` one writing
  that fails is enough. The originals stay paused and are reported; make room, then resume them in the same way.
* Connections to machines outside the group are not carried over. IPv4, one network device, one group per machine, no forks of forks.
* A data packet lost in transit at the capture is left to TCP. That case has not been tested.
* Secrets in memory and on disk are copied into every fork.
