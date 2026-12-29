# Coordinator contracts

What [cli/src/types.ts](../cli/src/types.ts) means. Frozen before the parallel work of Phase 2B.3; only the manager changes either file.
[The service's contract](phase-2b-service.md) says how the agent behaves.

## Invariants

These hold at the end of every `fork`, `remove` and `recover`, whatever failed, unless the outcome is `attention`:

1. Every original is `running`, wanted `running`, and its agent holds no gate: the last generation is `released` with gate `removed`, or was never known to it.
2. After `rolled-back` and `removed`, nothing the operation has made exists.
3. Nothing the operation has not made was changed or removed, also not if it carries the operation's tag, except pausing, resuming, arming and releasing the group's own originals.

And during a fork:

4. The first `pause` is asked only after every member reported `armed` with a closed gate, with every connection listed by both ends and none opening.
5. The first `capture` is asked only after every member was read as `paused`.
6. The first `resume` of a successful fork is asked only after **every** point is ready.
7. `Release` goes to originals only, never to a fork's machine.
8. No fork is created unless every original still said `armed` after its resume, and was released since.
9. A fork's machines are on the operation's own network, on planned addresses, with egress `false` from their creation.
10. The journal is on disk before the request it allows: a thing as `asked` before the request that makes it, `pauseAsked` before the first pause, a generation before its `Arm`.
    If it cannot be written, the request is not sent and the way forward ends.
11. A request that makes something is sent once per key, and a key is used once in an operation, also after a refusal. It is never repeated after `unknown`. What was not
    sent because its intent could not be written is `gone`: it is never looked for.
12. An original is resumed only on a **claim**, and only by the **run that asked for its pause**: that very run of the command had the cluster's **answer** to its pause, the
    journal's `paused` names the machine, and no read begun after that answer has shown it running since. No other process, and no later run, takes a claim over from the journal. The
    claim is given up **on disk before the resume is sent**, and so allows one resume. If that cannot be written, no resume is sent. **One further resume, and never a
    third,** is asked only after the cluster's clear refusal of the first, which shows that it did nothing; only if a read begun after that refusal still shows the pause; and
    only once the journal names the member in `retried`, **on disk before that request is sent**. Nothing is asked again after a resume without an answer, whatever the reason,
    nor after one that could not be written down first (the table under "What the answer to a resume allows"). A pause that was answered and is
    not in effect yet is waited for first: the claim is not spent on a resume that the cluster would refuse.
    With `exclusive`, the caller's word that nobody else pauses these machines, any paused original is resumed while the journal says `pauseAsked`. Nothing else is ever resumed.
13. A thing is stopped or removed only by an ID that is **on disk**, and only if an answer gave this operation that ID, or, with `adopt`, on the caller's word; and only
    if, read right before, it is in every respect that the cluster tells what that request made, and the only thing that is (below). A network that a group's machines are on is never removed.

`attention` means one of two things, and the result keeps them apart. `errors`: something could not be put right: a request needed for recovery kept failing until
`limits.recovery` ran out, something owned could not be removed, or an original was left paused because the cluster clearly refused its resume twice or because its resume could
not be written down first (12). Running `recover` again may help with the first two; the third is the operator's, and a later run reports that original as paused without a claim. `doubts`: something **cannot be known** (below). No `recover` ends
those, and no time does: only what shows the request to have arrived, or `acknowledge`. After `acknowledge` invariant 1 holds as far as the operator has seen to it.

## Operation

States are in order in `STATES`. A state is entered, and written, before its work begins.

| State | Work | Undo |
|---|---|---|
| planned | Members read and validated, addresses planned | — |
| network-ready | Entered after the network exists | Remove it |
| arming, armed | `Arm` to all; wait; compare connections | Release |
| pausing, paused | Pause all; the answered pauses written to the journal; read all as paused | Resume, release |
| capturing, captured | Capture all; every point ready | Same, remove points |
| resuming, resumed | Resume all; read all as running and still `armed` | Resume, release |
| releasing, released | Release all; `released`, gate `removed`, worker `exited`, exit code 0 | Release |
| copying, creating | Disks copied, machines made and running, read back and compared | Remove |
| activating | Every fork agent: worker `running`, `ready`, phase `active`, gate `open`, the generation, planned address, `restore_hook_seen`, `sequence` seen to advance twice, and the three counts kept in `agents.json` | Remove |
| checking | The caller's `check` | Remove |
| complete | | `remove` |

**Order of recovery:** resume every original that this run has a claim to (12), then release the generation at every original that runs, and only then remove: machines
(stop, remove), disks, points, network. One member's failure does not stop another's recovery. Points stay as long as their fork. A paused guest answers nothing: its gate
is opened once it runs, by a later `recover` or by the agent's own watchdog.

**Re-arm.** Allowed only if a member's `skipped.not_established` has `SYN_SENT` or `SYN_RECV`, at most `limits.rearms` times. Before each, every
original must be released (gate `removed`, exit code 0) and read as running after that; each re-arm uses a new generation and is in the result. A connection that
only one end lists, without an opening state anywhere, is a failure.

## Unanswered requests

`unknown` means: the request may have happened, or may still happen, **at any later time**. Virtax 0.1.19 gives a request no ID, no precondition and no lease. So three things
cannot be done, by any coordinator:

* **F1.** A request without an answer cannot be asked about, taken back or made void. Nothing that is read afterwards, and no time that passes, shows that it will not arrive.
* **F2.** A pause or a resume seen on a machine has no name on it, and pauses do not nest. Whose it is cannot be read.
* **F3.** A pause has no time limit, and a paused guest runs nothing, also not the agent's watchdog.

So nothing is concluded from the time that has passed, or from what a machine looks like. Parallax relies on answers only, and on three assumptions that no answer shows:
**A1** a request that was answered has taken effect or was refused, and is not applied again later; **A2** one request to make a thing makes at most one;
**A3** a read begun after an answer shows what that answer said.

**Claims.** An `Arm`, a pause or a resume of an original, and every request that makes a thing must not arrive unnoticed. Each is in the journal before it is sent (10). One
that is given up before it is sent, by `cancel`, a failure beside it or the time, is refused as `not-sent`: a clear no, and no doubt. Once begun it ends only with its answer or
at its own `limits.request`: neither `cancel` nor a failure beside it cuts it short, since that would make a request with an answer on its way into one of which nobody knows
what became. The SDK repeats a request by itself only after `NoLeader`, a clear refusal, for up to ten seconds; one that is given up meanwhile may still be sent after that, which is
one more way of arriving late and changes nothing: it has no answer. A claim that ends without an answer fails the fork. What has to be read before a request, such as the point and
its image before a machine is made, is read first and apart from it (`prepareFork`): that can be cancelled and repeated, and a failure there leaves no doubt.

**Whose pause it is.** `paused` in the journal names the members whose pause this operation asked for and the cluster answered; it is written again right after the answers,
before anything is captured. A member leaves it when a read begun after that answer shows it meant to run, and, on disk, **before this operation's own resume of it is sent**. From the answer until then the
member's pause is taken to be the operation's, and is undone on the way back, by the same run (12). One that somebody else resumes during the barrier ends the fork.
**A run that finds the journal of another does not resume anything on it**, whatever `paused` says: what the first run saw or asked after its last write is not on disk, so the
name there may be out of date, and the pause that is there now somebody else's. `recover` after a process that died while its originals were paused therefore reports them, and an operator ends it.
**A pause that is still coming about.** The answer to a pause says that the cluster took it, not that the machine is paused; until it is, the cluster refuses a resume as
`wrong-phase`, and that refusal uses the claim up. So the way back, also after `cancel` right after the answers, reads a member that is `running, wanted paused` again and again until it is paused,
and resumes it then; if a read shows it meant to run, the claim has ended and nothing is sent. Only when no more time is left than one request may take
(`limits.request` before the end of `limits.recovery`) is the resume asked all the same, once: refused, it leaves the member reported as `running, wanted paused`, a doubt, since it
will be paused and nobody will resume it but an operator.
**What the answer to a resume allows.** After the claim is given up it is not used again, with one exception, which is bounded: the cluster's clear refusal. Without
`exclusive`, this is all that the run which paused an original may still ask of it once its resume was sent, or was to be:

| The resume | What is asked after it |
|---|---|
| Has a good answer | Nothing. The original is read until it runs |
| Is **clearly refused** by the cluster: `refused`, the API's own answer that it did not take the request (it calls it invalid, in conflict, forbidden or over a limit), other than `wrong-phase` | It did nothing, and the claim is had again, for **one further resume**. The original is read again first: only if that read, begun after the refusal, still shows it paused or about to be is anything asked; one that shows it meant to run ends the claim. The member is then named in `retried` and taken out of `paused` in one writing of the journal, **on disk before the request is sent**, and `events.jsonl` has the note `resume once more` with what the cluster had said. Whatever this second request comes to, there is no third. If the way back has no time left for it (`limits.recovery`), it is not asked, and the refusal is an `error` of that run |
| Is clearly refused a second time | Nothing. The original is an `error` of that run: `it is paused after its resume was clearly refused twice (…): it is not resumed, and this run does not ask again` |
| Is refused as `wrong-phase`: the machine is not paused | Nothing: the pause that the claim was about is not what is there. If the original is seen paused after that, it is reported, as below |
| Is answered with `missing`: there is no such machine | Nothing. Reading it fails as well, which is an `error` |
| Has **no answer** (`unknown`): its time limit passed, the connection was lost, the control plane cannot be reached or has no leader, or anything else came back that is not a clear no | Nothing, however much time is left: the request may still arrive, at any later time (F1). `the resume of M: no answer` is a doubt, and the original is reported if it is paused |
| **Could not be written down first**: the journal with the end of the claim, or with the name of the further resume, did not reach the disk | It is **not sent**. That run asks nothing more on the claim, also not when the storage works again a moment later. The original is an `error`: `resume M: not asked, because … could not be written: …; what is paused stays paused, and this run does not try again` |
| Was on its way when the process died | Nothing, by any later run (above) |

Wherever nothing more is asked, an original that is paused **stays paused until an operator resumes it**: `parallax recover --exclusive`, on their word, or
`vx machine resume ID`. A later run without that word reports it and leaves it. A refusal is clear only as the cluster's own answer; nothing that is read, and no time that
passes, makes one of what came back. A resume that was given up before it was sent (`not-sent`, under "Claims") was not asked: the claim is as it was, and its one resume is still to come.
The further resume is no more conditional than the first: what stays possible for that (below) stays possible for it.
With `exclusive` none of this is a bound: a paused original is asked again while `pauseAsked` and while there is time, after a refusal as after no answer, and a
writing that fails is tried up to five times before the original is an `error`. That goes by the caller's word, not by a claim.

An original that is paused, or about to be, and is **not** named in `paused` is left exactly as it is, and
reported: it may be this operation's own pause that arrived without an answer, or somebody else's, and these cannot be told apart (F2). `exclusive` (`--exclusive`) is the
caller's word that nobody else pauses or resumes the machines of the group while one of its operations is unfinished: then any paused original is resumed while `pauseAsked`.
It is an **assertion, not fencing**: neither Parallax nor Virtax checks or enforces it, it keeps nobody from pausing a machine, and it proves nothing about whose pause was seen. If
it is wrong, Parallax undoes somebody else's pause. It is off unless asked for, and it ends no doubt. `--take-over` and `acknowledge` are of the same kind: they record what
the operator decided, and make nothing certain that was not.

**Doubts** are in the result and the journal as `doubts`. Each stays until what is named in the last column:

| Doubt | Means | Ended by |
|---|---|---|
| `the pause of M: no answer`, `the resume of M: no answer` | This process asked and has no answer | `acknowledge` |
| `a pause or a resume of the originals: the process that asked for them did not record that every one had its answer` | Another process, or a later run, takes up a journal with `pauseAsked`. The journal is written before a request: it says what may have been asked, never what was answered | `acknowledge` |
| `original M (ID) is paused, and this run of parallax has no claim to that pause: only the run that asked for a pause and had its answer may end it, and once: it is not resumed` | See above. Its gates are not asked for: it answers nothing | It runs again: by its other user, `vx machine resume`, or `recover --exclusive`. Or `acknowledge` |
| `the Arm of M with generation G: no answer, and its agent does not know the generation` | The gate it would shut is not shut now, and may yet be: then the watchdog opens it after `limits.watchdog` seconds | The agent knowing the generation, which is then released. Or `acknowledge` |
| `the making of KEY: no answer, and nothing with its marks is there` | It may yet be made | The thing appearing, which is then an error until it is adopted or loses its marks (below). Or `acknowledge` |

With a doubt the outcome is `attention`, however often `recover` is run. Everything that can be put right is put right at once all the same: originals that this run has a claim to resumed, gates
opened, what is known to be the operation's removed. `pauseAsked` is cleared only by the process that asked, once every pause and resume it asked has its answer and every original was read
running after that; a process that only has the journal never clears it. While an operation is `running` or `attention` its group cannot be forked, and no other fork of the
group is removed while its originals may be paused.

`limits.settle` is a courtesy, not evidence: the way back waits that long before it looks by marks for a thing made without an answer, and looks at the originals once more
after it if anything was in doubt, so that what arrives promptly is put right without the operator. It ends no doubt.

**`parallax acknowledge FORK [REPORT]`** is the operator's word that they have looked at the originals. It runs the way back once more. If anything is wrong (`errors`), the
operation stays `attention`. So it does if originals are found paused, unless `REPORT` names exactly these: every answer that says that originals are left paused has such a
`report`, eight digits made from the operation and those machines, and only who was given that answer can name it. That the journal has the finding proves nothing: a recovery may have
written it down and died before it said it. Otherwise, with doubts only, it ends the operation, `rolled-back` or `removed`, and records what was acknowledged and when. From then on nothing is asked of
an original on behalf of this operation: one that was reported as not resumed stays paused, and a gate it holds is opened by the agent's watchdog once it runs.
Things whose making had no answer stay `asked`: every later `recover` looks for them, and what has appeared makes the operation `attention` again.

**What stays possible, and cannot be prevented with this API:**

* A pause that arrives after the acknowledgment pauses an original until somebody resumes it: `vx machine resume ID`. A resume or an `Arm` that arrives late resumes an
  original that somebody else has paused meanwhile, or shuts a gate until the watchdog opens it.
* From the answer to its pause until it is seen to run, a member's pause counts as the operation's for the run that asked for it. If somebody else resumes and pauses it within
  that time and that run does not see it running in between, its way back undoes that pause too: pauses do not nest (F2).
* The resume itself is not conditional: whatever is read before it, somebody else can resume and pause the machine before it arrives, and it then undoes their pause.
  So it is with the one further resume after a clear refusal: the read between the two shows what was so when it was answered, and no more.
* **Every process that dies, or is killed, between its first pause and its last resume leaves originals paused until an operator resumes them.** `recover` reports them and leaves
  them, also those whose pause the journal shows to have been answered; `recover --exclusive` or `vx machine resume` resumes them. This is the accepted price of never
  undoing somebody else's pause on the strength of a record that may be out of date.

| Request | Without an answer |
|---|---|
| Pause, resume, `Arm`, create network, capture, copy disk, create fork | The fork fails. A doubt, as above |
| Resume on the way back | A doubt, and not asked again: its claim is used (12); only a clear refusal allows one more, named in the journal first. With `exclusive` asked again while the original is still paused |
| Release, stop, remove | Read, then asked again until it is so or `limits.recovery` ends. `missing` after a removal is success. Repeating them does no harm, so they leave no doubt. IDs are never used twice |

Reading can always be repeated. A read that keeps failing on the way forward fails the fork; in recovery it is repeated.

## What is the operation's own

Tags and labels can be copied, so they alone never lead to a removal. A thing is the operation's if its ID was in an answer, and it is removed only once that ID is on disk: else a
successor would not know which one went, and look for it again. A request without an answer is looked for by its marks, after `limits.settle`. What has them is **reported and
left**, `KEY: ID has its marks, and no answer says that this operation made it`, as `attention`: it is most likely the operation's, and nothing can show it. `adopt` (`--adopt`) is the
operator's word that things with a fork's marks are that fork's, an assertion like `exclusive`. Also then there has to be exactly **one** thing of that kind with the operation's tag, label, key and name. If there are more, if the only one has another
name, or if another turns up after one was removed, what is there stays. While a machine is left like that, no disk, point or network is tried: it may hold them.

An ID on record is no licence by itself: the record may be wrong, and marks can be copied onto something else. Right before each request that stops or removes a thing it is read, by its ID,
and has to be **exactly what that request made**, by everything the cluster tells of it: its kind, the operation's tag and both labels, the name that this key gives; a machine on no
network but the operation's own; a point of the member's own original; the network with the range that was planned. Where the cluster tells no such fact (a disk has none, and an
adapter may leave them out) the marks and the name decide. One request makes one thing (A2): if a **second** thing is there that is as exactly what the same key would have made, nobody
can tell from here which of the two the answer named, and **neither is removed**. A network that any group names as its own, which its originals are on, is never removed, whatever a journal says.
All these cases, and a protected ID, are `attention`, for a person to look at. The cleaning ends only after a listing that agrees that
nothing of the operation is left; that a thing whose making had no answer is not in it is a doubt, not an end.

While a request has no answer, any unrecorded thing of its kind with the tag or the operation label that is not fully marked and named as one of these requests
would have made it, is looked for among everything in the cluster; it is `attention` as well and stays. Whoever says that a thing is theirs takes the tag and both labels away; the next `recover` then ends.

What cannot be told apart or found: something from a request without an answer that lost its tag and its operation label before it was seen; a request that never arrived, and one foreign thing made meanwhile with exactly the same tag, label, key and name;
a journal whose ID for a key was exchanged for that of a foreign thing which has all of that key's marks, its name and its place, while what the operation made is gone. Whoever can
write the journal and the cluster's marks so is outside what these checks are for.

## Cancellation

`cancel` ends the way forward at the next opportunity. A request that was not yet sent is not sent; one that is under way is waited for, up to its own time limit, so that
cancelling leaves no doubt behind. The result is then `rolled-back` with `cancelled: true`. Recovery has its own time and
ignores `cancel`. Once `complete` has been written, `cancel` has no effect. On the command line: the first and second Ctrl-C cancel, a third ends the process,
printing `parallax recover`.

## Recovery by another process

`recover` takes over an operation only if its owner has **ended for certain**: in this boot and this process namespace there is no process of that number, or it is a zombie, or
it has another start time. What became of an owner is one of three things, and only the first allows taking over: `ended`; `alive`; `unknown`, which is an owner of another
boot or another container, one written by an older version, and every case in which `/proc` cannot be read. An `alive` owner is left alone: its operation is `running` in the
answer, and the exit code is 2. For an `unknown` one the answer is `attention`, says so, and nothing is touched; `recover --take-over` is the operator's word that such a
process has ended. A process that is seen to run is never taken from, whatever is said. A process that cannot establish which process it is itself begins nothing.

Operations whose originals may be paused come first, and one that fails does not keep the others waiting. If somebody else has the group's lock than the
operation's owner it waits, and after `limits.recovery` says `attention`. `remove` is refused while
another operation of the group may have left originals paused, or if two of the name are not finished. `recover` treats
an operation interrupted before `complete` as failed and rolls it back; it never continues a fork. An operation written `complete` is left as it is. It can be ended at any time
and run again; on an operation at rest it changes nothing, and on one at `attention` only what has changed since: it puts right what arrived meanwhile. It works from the journal and the cluster alone, and for what the
journal allowed and does not show answered it says the doubts above. An end that cannot be written to the journal, after five tries, is `attention`, and the answer says so. If it was `complete` that could not be written, the fork is
only taken down once the journal says that it is no longer complete; else it stays, as `attention`. `recover` opens the originals' gates also if it cannot write the journal, but it needs a
state directory in which it can make its lock: on a full disk make room first, or resume the originals by hand as below. A `recover` that cannot look for what an unanswered request may have made says `attention` and changes nothing.

**Limits.** Without the control plane nothing can be resumed: originals paused at that moment stay paused until it can be reached, for as long as the run that paused them still
tries, and after that until an operator resumes them. The
guest's watchdog does not run in a paused guest. If the state directory is lost as well, resume the originals by hand:
`vx machine resume ID`, then wait for the watchdog; things to remove carry the tag `parallax-op-…`.

**A caller that knows whose journals these are** gives `Setup.admit`: it is asked about every journal under the group's lock, by `recover`, `remove` and `acknowledge`, right before
anything is done for it, and by `fork` about the new one before it is written. One that it refuses is not touched, and that is said. The live runner does so (`admission` in `cli/bench/live.ts`).

## Marks and the state directory

Tag `parallax-<operation>`; labels `parallax-operation`, `parallax-key`. Keys: `network` (`network-2` and so on for each further address range, if one was taken meanwhile), `point-MEMBER`, `disk-MEMBER-BLOCK`, `machine-MEMBER`. A group in which two
disks would get the same key is refused before anything is paused. Labels are set explicitly on everything, because Virtax lets points and forks inherit an original's.

`$PARALLAX_STATE` or `~/.local/state/parallax`, mode 0700: `groups/NAME.json`, `operations/ID.json`, `locks/group-NAME`, `evidence/ID/{events.jsonl,result.json,agents.json}`.
Files are written to a temporary name, synced, renamed, and the directory synced. No credentials are ever written.

Machine IDs in `$PARALLAX_PROTECT` (separated by commas) can never be group members and are refused in every changing call. A group with a member that was
protected later is refused by `fork`. If that happened while its original was paused, `recover` cannot resume it: take the protection away first.

A machine is in one group at most, because the lock is the group's. Groups are made, and names of forks taken, one at a time, under a lock over all groups. `memoryInUse` fails if any worker has not said its figure.

## Command line

```
parallax group create NAME --machines MEMBER=MACHINE,...   MACHINE: an ID, or a name that exactly one machine has
parallax group remove NAME
parallax fork GROUP --name FORK [--exclusive] [--adopt]
parallax list | status FORK
parallax remove FORK [--adopt]
parallax recover [--take-over] [--exclusive] [--adopt]
parallax acknowledge FORK [REPORT] [--exclusive] [--adopt]
```

`--json` prints one JSON document on standard output; messages go to standard error. The cluster is `VIRTAX_API` and `VIRTAX_API_KEY` from the environment.
`--exclusive`: nobody else pauses or resumes the machines of these groups. `--take-over`: a process that cannot be looked up from here has ended. `--adopt`: what has a
fork's marks is that fork's. All three are the operator's word, and nothing checks them. In the output `FAILED` lines are `errors` and `NOT KNOWN` lines are `doubts`.

| Exit | |
|---|---|
| 0 | Done |
| 1 | Failed; nothing is left. Originals run, or, if it failed at `planned` or `network-ready`, were not touched: one that did not run before does not run now |
| 2 | `attention`, or an operation that another process still works on: read the message. `FAILED`: run `parallax recover` again. `NOT KNOWN` only: look at the originals, then `parallax acknowledge FORK`, with the report if the output names one |
| 64 | Wrong use; nothing was started |

## Counting for Milestone 2

An **attempt** is one call of `fork`, the PostgreSQL checks and one `remove`. It **succeeds** only if the fork is `complete`, all mandatory checks passed with
their evidence present, the coordinator's own records show it (below), the removal is `removed`, the inventory equals that before the attempt, and the originals passed their checks afterwards. Anything else sets the
count of consecutive successes to zero and is recorded; missing evidence is a failure. Attempts are numbered without gaps over the whole session. The report states all attempts,
all re-arms (also those of an attempt whose runner was killed, from the coordinator's records), every reset and the **final** run of consecutive successes. Twenty means attempts N to N+19 with nothing between them left out.
Originals are never restarted or replaced within a run.

**Which operation an attempt is.** The runner writes the attempt's `operation.json` twice: when the attempt begins, before `fork` is called, with `operation: null`; and again with the
operation's ID, which `fork` tells its caller (`ForkRequest.begun`) once its journal is on disk and before anything is asked. Both times the file is written to a temporary name, synced
and renamed, and its directory synced. Re-arms are counted from that operation's records alone, never from one found by the fork's name, which can be used again. An attempt whose
note says `null` had asked for nothing: it has no re-arms. An attempt **without** the note, or with one that cannot be read or does not fit, is `unaccounted`, and so is one whose
operation's records cannot be read: its number of re-arms is published as **not known**, never as none, and the summary names the attempt.

## Reliability evidence

`attempts.jsonl`, one line per attempt: `{version: 1, attempt, startedAt, fork: ForkResult, checks: [{name, ok, detail, mandatory}], removal: RecoverResult | null,
inventorySame, memory: {before, during} | null, success, reasons: [...], consecutive, requiredChecks: [...], files: {PATH: SHA-256}, seal, unaccounted?}`. `summary.json`: `{version: 1, attempts, successes, rearms, unaccounted, resets: [{attempt, reasons}], consecutive, required, met,
timings: {name: {median, worst, values}}, problems?}`. The summary is computed from `attempts.jsonl` alone and can be computed again, except for `problems`: what the look at the end found (below).

The check `coordinator-evidence` is in every attempt that counts, and a line without it that claims success is refused. `bench/evidence.ts` judges, after the removal: `result.json`,
`agents.json`, `events.jsonl` and the journal are there, whole, well-formed, and of one operation that no earlier success has counted; every member was armed with a closed gate, still armed after the capture, released, and active in the
fork with the same connections by their ports, none closed; each re-arm: armed, released, read as running after that and never otherwise, and for the opening connections it names; no record failed to be written and the journal has no errors, also from the removal; **what each reading said**: every original running at each reading before its pause, paused at the last before the captures and not running since the answers to the pauses, running at the last before the releases and not paused since it first was; every machine of the fork running; each point ready and of its own original; events in the order of their times, each of the state it is in, with no failure on the way and no original touched after the end; everything the journal has was made by an answered request of the events; points and machines are those of the journal; one answered pause, capture, ready point, resume and release for each original; the last arming before the first pause, the last pause before the first
capture, the last ready point before the first resume, the last resume before the first release; everything recorded as removed. Only a simulation may leave the records out, and is marked as one.

It also holds **what each agent said at one step against what it said at the others**, as the accepted agent behaves (`agent/src/group.rs`): it finds its connections once, when it is armed, and
reports nothing more until it is released or wakes in a fork. So the report after the capture is the very report from before the pause; the one at the release is the next, of the same
connections with the same sockets and the same ones left out; the fork has those connections with those sockets (a connection that the application had not accepted gets its socket's number
there), and `agents.json` keeps the counts of the **three reports** by which each fork's agent was taken to be working (`sequences`): each later than the one before, the first later than the arming, the
last the one that is kept. Every agent says which machine it was told it is in: its own, and in a fork its original's or its own. All members are armed with one watchdog, every time.

And **when each request began against when what it waits for was answered**, not only the order in which they ended: in each state the batches follow each other (the originals read,
then their agents, then the addresses in use, then the network; the resumes, the readings, the agents; the disks made, then awaited; the forks prepared, made, then read); of one member one
thing is asked at a time, all the way; nothing is asked of a thing before the answer that named it; in the removal each pass begins with a listing and asks nothing before it is answered,
the machines go before the disks, the points and the network, each thing is looked at and that look answered before it is stopped or removed, and the next listing follows all of it.
A stop or a removal that the cluster **clearly refused** (a disk that is not let go yet, a network that still has a net on it) does not fail the fork by itself, if the records show that
the thing then went: it was looked at again, a later removal of it had a good answer, or had none and the thing was missing after that, and the last listing came after all of it. The
refusal stays in `events.jsonl` with what the cluster said. A thing that was refused and went without such a request, or did not go, is no success.
The whole time of a fork (`timings.total`) is the time of the event that says it is complete.
The caller's check is recorded with its verdict (`passed: …`), and where the caller gave one, the records have to show it.

Every record is first held against its shape (`bench/shape.ts`): **each field that it has to have, of its kind, and no other**. Then what the fields say about each other is judged.

The application's checks are named beforehand (`requiredChecks`): each has to be there once, mandatory and passed. For PostgreSQL these are the twelve of `demo/postgres/judge.ts` and
`evidence-association` (`demo/postgres/record.ts`), which judges the nine files together: every one is whole and carries the attempt's own token; `meta.json` names the attempt, the operation and the
address of the fork's `pg-1`; the probes were those of the originals' addresses that the coordinator gives, and of the internet, and the controls went to the fork's `pg-1`; in all five observations, and
not only the last, it is the same cluster with the same two replication connections, the same two sessions of the client, the same processes and a client's log without a gap; tables and marks on all three servers are those of that
moment; each branch goes on from the state before the fork, and the migration and the marks lie between the two looks at their branch. They are judged from the files alone.
What one field says is held against the others: a probe is kept with what it **ended with** (`code`, and the first line it said), and its outcome has to be the one that this ending means;
a session's state is one of `active`, `idle`, `idle in transaction`; the new connection's server process is none of the four that were carried over; a progress mark has the attempt's name in it,
literally; the client's sessions come from the client's address and each replica's receiver from that replica's, in the fork as well, since a carried connection keeps the addresses it was made with;
and within one look nothing lies beyond the primary: an observation reads the client first, then the replicas, then the primary, and the primary's position in its log by a statement of its own after
everything else, so no replica has more rows, and nothing was sent or replayed further, than the primary says in the same look; and each later look's primary has all that anybody had at the look before.

**A line of `attempts.jsonl`** that claims success is refused if anything in it says otherwise: a cancelled fork, an error, a doubt or something left in either answer, a removal that did not begin at `complete` or
is of another operation, a check that is missing, failed or was not asked for, more re-arms than are allowed or of another operation, a phase without its time, a count that does not follow from the line before.
`files` has the SHA-256 of every file of the attempt's evidence, `operation.json` and the coordinator's own records included. `seal` is the SHA-256 of the line and of the line before, so
that one that was changed, left out or moved is refused.

**At the end of a session everything is judged again** (`recheck` in `bench/reliability.ts`), after the cleaning: the lines are those that the runner wrote; every success passes the
coordinator's and the application's checks once more, from its files; there is no attempt or operation in the directory without a record; and, **last of all**, no file of any attempt is gone, changed or added:
the judging takes its time, and the digests are compared after it, so that what goes meanwhile is found. What is found is in `problems` of `summary.json`, in the report and in
`verdict.json`, and the goal is then not met, whatever was counted before.

**The session's own records** (`cli/bench/live.ts`). What a live session says of itself before its attempts, `before.json`, `session.json`, `machines.json`, `versions.json`, the group's file and the
events of making its four machines, is **sealed when the attempts begin**: `setup.json` has the length and the SHA-256 of each, and a record that is not there then ends the session before any
fork. At the end each has to be what it was; of the session's own events, to which the cleaning adds, the part that was there. Every attempt has to carry the session's name and number, and every
success to be a fork of the four machines of `machines.json`, each under its own name. Then the verdict is written and the manifest made, which reads every file after all else. After
it the session looks once more, without judging anything again: it **passes only if** what each attempt recorded of its files is in the manifest and on disk as it was, with nothing added;
`attempts.jsonl` has the attempts that this process wrote; what was sealed is still that, `setup.json` byte for byte; and `setup.json`, `after.json`, `recovery.json`, the summary, the
report and the verdict are there. Otherwise the verdict is written again as not passed. What goes after that is found by the manifest itself, by whoever checks it.

**What these checks are for.** The operator is trusted and the machine the session runs on is not compromised. Within that the records have to show: a fork or a removal that did not go as it should;
evidence that was lost, cut or never written; a record changed after it was recorded; a mandatory record that is missing; and results that contradict each other. They are not
meant to withstand evidence that was made up before it was recorded, records rewritten together with their digests and seals, or an administrator who is the adversary. None of that
bears on what is removed: cleaning goes by the rules above, whoever wrote the records.

**What this cannot show.** The judges find records that are missing, cut, of something else, or that contradict each other or the answer. The seals and digests are no signatures: whoever rewrites all records
consistently, digests and seals included, is not found out from the records themselves. The manifest over a session's directory shows a change made after the session, to whoever has noted its checksum.
Some fields are said in one place only, and nothing else contradicts another value of the right kind there: the wall clock; an agent's own clock and its counts of packets, in a report that no later
reading repeats; the first two of the three counts of a fork's reports, between the arming and the last; the words of the caller's check after its verdict; in PostgreSQL the times of the looks and
the positions in the write-ahead log **within their bounds**, and which process the new connection has, as long as it is none of the four. They are listed, each with its reason, as `FREE` in
`cli/test/harness/tampering.test.ts` and `demo/postgres/record.test.ts`, which change every other field of every record in turn; a value beyond one of those bounds has a test of its own.
What an agent, a server or the cluster said wrongly in the first place is recorded as it was said.
