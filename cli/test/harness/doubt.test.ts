// What cannot be known, and what is done about it. Virtax 0.1.19 has no way to ask what became of a request, to take one back or to make it void, and a
// pause that is seen on a machine has no name on it. So nothing is concluded from the time that has passed or from what an original looks like:
//
//   - a request that must not arrive unnoticed (an Arm, a pause, a resume, the making of a thing) and has no answer stays a doubt of its operation;
//   - an original is resumed only if the answer to this operation's own pause of it is on record; any other that is paused is said, and left as it is;
//   - a doubt is ended by what shows the request to have arrived (the thing it made, the generation it armed), or by the operator, with `acknowledge`.
//
// The first seven tests are the reproductions of the tenth review (of 3c9c231), each with what it found. A late arrival is made to happen at the very
// moment the test needs it, by changing the machine as the request would have: on the cluster the two cannot be told apart, which is the whole matter.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runReliability, recordLost } from "../../../bench/reliability.ts";
import { PROCESSES, Store, type Owner } from "../../src/store.ts";
import type { Journal, Setup } from "../../src/types.ts";
import { journals } from "../fake/check.ts";
import { at, DEAD_PID, Death, fault } from "../fake/faults.ts";
import { breaking } from "../fake/storage.ts";
import { directory, leftPaused, load, NOT_ADOPTED, once, Rig, show, SMALL } from "../fake/support.ts";

type Any = any; // eslint-disable-line -- a death is brought about from outside
const make = await load();
const alive: NonNullable<Setup["alive"]> = (owner) => owner.pid !== DEAD_PID;
const UNRECORDED = "a pause or a resume of the originals: the process that asked for them did not record that every one had its answer";
const NAMES = ["alpha", "bravo", "carol", "delta"];
const left = (rig: Rig, name: string, how = "paused") => leftPaused(name, rig.world.ids[name]!, how);
const phase = (rig: Rig, name: string) => rig.cluster.machinesById.get(rig.world.ids[name]!)!.phase;
const resumes = (rig: Rig, name: string) => rig.cluster.log.filter((r) => r.method === "resume" && r.member === name);
const journal = (rig: Rig, fork = "one") => journals(rig.state).find((j) => j.fork === fork)!;
/** The operator's last word on a fork whose originals all run: it is over. */
async function closed(rig: Rig, how: Partial<Setup> = {}, fork = "one"): Promise<void> {
  const result = await rig.coordinator(how).acknowledge(fork);
  assert.deepEqual([result.outcome, result.errors, result.doubts], ["rolled-back", [], undefined]);
  assert.equal(show(await rig.check()), "");
}

// ------------------------------------------------------------ the tenth review

test("finding 1: a pause that arrives after the last look, and before the recovery has ended, is not missed: no recovery says that it is over", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, alpha = rig.world.ids["alpha"]!, limits = { ...SMALL, request: 350, settle: 55 };
  cluster.faults = [fault("never", at("pause", "alpha"))];
  const result = await rig.fork("one", "attention", { limits });
  assert.deepEqual(result!.doubts, ["the pause of alpha: no answer"]);
  assert.equal(journal(rig).pauseAsked, true);
  // The review's window: a recovery reads the originals, is held up by a slow listing, reads them once more, and the pause arrives before it has ended.
  cluster.faults = [fault("slow", at("list"), 250)];
  let reads = 0;
  cluster.onEnd.push((r) => { if (r.method === "machine" && r.target === alpha && ++reads === 2) cluster.byAnother("pause", alpha); });
  const [first] = await rig.coordinator({ limits }).recover();
  assert.equal(reads, 2, "it arrived after the last look of this recovery");
  assert.deepEqual([first?.outcome, first?.errors, first?.doubts], ["attention", [], [UNRECORDED]]);
  assert.deepEqual([phase(rig, "alpha"), journal(rig).outcome, journal(rig).pauseAsked], ["paused", "attention", true]);
  // The next one sees it, and says so. Whose pause that is, nobody can tell: it is not resumed.
  const [second] = await rig.coordinator({ limits }).recover();
  assert.deepEqual([second?.outcome, second?.errors, second?.doubts], ["attention", [], [UNRECORDED, left(rig, "alpha")]]);
  assert.deepEqual([phase(rig, "alpha"), resumes(rig, "alpha").length], ["paused", 0]);
  await assert.rejects(rig.coordinator({ limits }).fork({ group: "shop", name: "two" }), /fork one of shop was not finished; run parallax recover first, and then parallax acknowledge one/);
  // The operator knows that nobody else pauses these machines, and says so; then that everything was looked at.
  const [third] = await rig.coordinator({ limits, exclusive: true }).recover();
  assert.deepEqual([third?.outcome, third?.actions, third?.doubts], ["attention", ["resumed alpha"], [UNRECORDED]]);
  assert.equal(phase(rig, "alpha"), "running");
  await closed(rig, { limits });
  assert.equal((await rig.fork("two", "complete"))?.outcome, "complete");
});

test("finding 1: a thing that is made after the listing was taken is not missed either", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, before = cluster.nets.size, limits = { ...SMALL, request: 400, settle: 40 };
  cluster.faults = [fault("never", at("createNetwork"))];
  const result = await rig.fork("one", "attention", { limits });
  assert.deepEqual(result!.doubts, ["the making of network: no answer, and nothing with its marks is there"]);
  // The review's window: the listing of everything, with which a recovery looks for what was made without an answer, is taken before the network is made
  // and comes back after. It is the last look of that recovery.
  const j = journal(rig), list = cluster.list.bind(cluster);
  let made = 0, later = 0;
  cluster.list = async (call, tag) => {
    const snapshot = await list(call, tag);
    if (made > 0) later += 1;
    else if (tag === undefined) {
      cluster.addNetwork("one-network", "10.70.0.0/24", [j.tag], { "parallax-operation": j.id, "parallax-key": "network" });
      made = 1;
    }
    return snapshot;
  };
  const [first] = await rig.coordinator({ limits }).recover();
  assert.deepEqual([made, later], [1, 0], "the network was made after the last listing of this recovery was taken");
  assert.deepEqual([first?.outcome, first?.errors, first?.doubts], ["attention", [], ["the making of network: no answer, and nothing with its marks is there"]]);
  assert.equal(cluster.nets.size, before + 1);
  // It has the marks. No answer gave this operation its ID, and others can copy marks: it is said, and stays, until the operator says whose it is.
  const [marked] = await rig.coordinator({ limits }).recover();
  assert.deepEqual([marked?.outcome, marked?.actions, marked?.errors.length], ["attention", [], 1]);
  assert.match(marked!.errors[0]!, NOT_ADOPTED);
  assert.equal(cluster.nets.size, before + 1);
  const [second] = await rig.coordinator({ limits, adopt: true }).recover();
  assert.deepEqual([second?.outcome, second?.actions, second?.errors, second?.doubts], ["rolled-back", ["removed network"], [], undefined]);
  assert.equal(cluster.nets.size, before);
  assert.equal(show(await rig.check()), "");
});

test("finding 2: an original that somebody else paused is not taken for the pause that had no answer: it is not resumed, and nothing is concluded from it", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, alpha = rig.world.ids["alpha"]!, limits = { ...SMALL, request: 160, settle: 55 };
  // Our pause of alpha has no answer and arrives 600 ms after it was given up. Somebody else pauses alpha 70 ms after ours was asked.
  cluster.faults = [fault("late", at("pause", "alpha"), 600)];
  let other: Promise<void> | undefined;
  cluster.onStart.push((r) => { if (r.method === "pause" && r.member === "alpha") other ??= sleep(70).then(() => cluster.byAnother("pause", alpha)); });
  const result = await rig.fork("one", "attention", { limits });
  await other;
  assert.deepEqual(result!.doubts, ["the pause of alpha: no answer", left(rig, "alpha")]);
  // The others, whose pauses were answered, run again. Alpha is as its other user left it.
  assert.deepEqual(["alpha", "bravo", "carol", "delta"].map((name) => [phase(rig, name), resumes(rig, name).length]), [["paused", 0], ["running", 1], ["running", 1], ["running", 1]]);
  assert.deepEqual(journal(rig).paused, []);
  // That user resumes it. Then ours arrives after all: it was on its way the whole time, and what was seen meanwhile said nothing about it.
  cluster.byAnother("resume", alpha);
  await cluster.quiesce();
  assert.equal(phase(rig, "alpha"), "paused", "our own pause, 600 ms late");
  const [seen] = await rig.coordinator({ limits }).recover();
  assert.deepEqual([seen?.outcome, seen?.errors, seen?.doubts], ["attention", [], [UNRECORDED, left(rig, "alpha")]]);
  assert.equal(resumes(rig, "alpha").length, 0);
  await rig.coordinator({ limits, exclusive: true }).recover();
  assert.equal(phase(rig, "alpha"), "running");
  await closed(rig, { limits });
});

test("finding 3: a way back that cannot write asks for no resume; the claims stay on record, and no later run uses them", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, limits = { ...SMALL, recovery: 400 };
  // The capture is refused, and no journal of the way back reaches the disk.
  cluster.faults = [fault("refused", at("capture", "bravo"))];
  const storage = breaking(rig.state, { what: "journal", when: "before", hits: (_n: number, j: Journal) => j.errors.length > 0 } as Any);
  const result = await rig.fork("one", "attention", { limits });
  storage.heal();
  assert.match(result!.errors.join("; "), /the end of the claim to the pause could not be written: .*EIO/);
  assert.equal(cluster.log.filter((r) => r.method === "resume").length, 0, "no resume without its record");
  assert.ok(NAMES.every((name) => phase(rig, name) === "paused"));
  const j = journal(rig);
  assert.deepEqual([j.state, j.pauseAsked, [...j.paused!].sort()], ["capturing", true, NAMES]);
  const [next] = await rig.coordinator({ limits: { ...limits, recovery: SMALL.recovery } }).recover();
  assert.deepEqual([next?.outcome, next?.errors, next?.doubts], ["attention", [], [UNRECORDED, ...NAMES.map((name) => left(rig, name))]]);
  assert.ok(NAMES.every((name) => phase(rig, name) === "paused" && resumes(rig, name).length === 0));
  await rig.coordinator({ limits: { ...limits, recovery: SMALL.recovery }, exclusive: true }).recover();
  assert.ok(NAMES.every((name) => phase(rig, name) === "running" && resumes(rig, name).length === 1));
  await closed(rig);
});

test("finding 3: a resume that was on its way when its process died is a doubt, and what is paused after that is left as it is", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, alpha = rig.world.ids["alpha"]!, limits = { ...SMALL, request: 90, settle: 45, recovery: 500 };
  // The capture is refused; the way back asks for the resumes, of which alpha's arrives 620 ms late, and dies.
  cluster.faults = [fault("refused", at("capture", "bravo")), fault("late", at("resume", "alpha"), 620)];
  const death = new Death(rig.state, {});
  let onItsWay!: () => void;
  const givenUp = new Promise<void>((yes) => (onItsWay = yes));
  cluster.onStart.push((r) => { if (r.method === "resume" && r.member === "alpha") (death as Any).die(); });
  cluster.onEnd.push((r) => { if (r.method === "resume" && r.member === "alpha" && !r.ok) onItsWay(); });
  void rig.coordinator({ limits, cloud: death.wrap(cluster), onJournal: death.onJournal }).fork({ group: "shop", name: "one" });
  rig.state = await death.dead;
  // The claim was given up on disk before the resume was asked for. The others may still have theirs, and then are resumed by the next recovery.
  assert.deepEqual([journal(rig).pauseAsked, journal(rig).paused!.includes("alpha")], [true, false]);
  await givenUp;
  const [first] = await rig.coordinator({ limits, alive }).recover();
  assert.deepEqual([first?.outcome, first?.errors, resumes(rig, "alpha").length], ["attention", [], 1]);
  assert.deepEqual(first?.doubts, [UNRECORDED, ...NAMES.filter((name) => phase(rig, name) === "paused").map((name) => left(rig, name))]);
  assert.ok(first?.report, "the originals that are left paused have a report to name");
  // The dead process's resume arrives; nothing could have stopped it, and nobody was told that it was over. Then somebody else pauses alpha: that stays.
  await cluster.quiesce();
  assert.equal(phase(rig, "alpha"), "running", "the old resume arrived");
  cluster.byAnother("pause", alpha);
  const asked = resumes(rig, "alpha").length, [again] = await rig.coordinator({ limits, alive }).recover();
  assert.deepEqual([again?.outcome, again?.actions, again?.doubts?.includes(left(rig, "alpha"))], ["attention", [], true]);
  assert.deepEqual([phase(rig, "alpha"), resumes(rig, "alpha").length], ["paused", asked]);
  await rig.coordinator({ limits, alive, exclusive: true }).recover();
  assert.ok(NAMES.every((name) => phase(rig, name) === "running"));
  await closed(rig, { limits, alive });
});

/** The newest lock of the group and the journal of the fork, as if this process had not written them but `owner`. */
function ownedBy(rig: Rig, owner: Owner | null): void {
  const locks = join(rig.state, "locks"), newest = readdirSync(locks).filter((n) => n.startsWith("group-shop.")).sort((a, b) => Number(b.split(".")[1]) - Number(a.split(".")[1]))[0]!;
  writeFileSync(join(locks, newest), JSON.stringify({ version: 1, owner }));
  const path = join(rig.state, "operations", `${journal(rig).id}.json`);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), owner }));
}
/** While `work` runs, the boot's name cannot be read: as in a container whose /proc is hidden. */
async function blind<T>(work: () => Promise<T>): Promise<T> {
  const read = fs.readFileSync;
  fs.readFileSync = function (this: unknown, path: unknown, ...rest: unknown[]) {
    if (path === "/proc/sys/kernel/random/boot_id") throw Object.assign(new Error("denied"), { code: "EACCES" });
    return (read as Any).call(this, path, ...rest);
  } as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    assert.throws(() => PROCESSES.place(), /denied/, "the place of this process cannot be read now");
    return await work();
  } finally {
    fs.readFileSync = read;
    syncBuiltinESMExports();
  }
}

test("finding 4: a fork whose process cannot be looked up is not taken for dead: its machines stay, whatever /proc gives", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, limits = { ...SMALL, request: 1500 };
  // A fork whose machines are made and whose activation is being waited for.
  const agent = cluster.agent.bind(cluster), originals = new Set(Object.values(rig.world.ids));
  let reached!: () => void, release!: () => void;
  const activating = new Promise<void>((yes) => (reached = yes)), held = new Promise<void>((yes) => (release = yes));
  cluster.agent = async (...words: Parameters<typeof agent>) => {
    const reply = await agent(...words);
    if (!originals.has(words[0]) && cluster.log.filter((r) => r.method === "createFork" && r.ok).length === 4) { reached(); await held; }
    return reply;
  };
  const forking = rig.coordinator({ limits }).fork({ group: "shop", name: "one" });
  await activating;
  const machines = cluster.machinesById.size;
  const during = await blind(() => rig.coordinator({ limits }).recover());
  assert.deepEqual(during, [{ operation: journal(rig).id, before: "running", outcome: "running", actions: [], errors: [] }]);
  assert.equal(cluster.machinesById.size, machines);
  release();
  const result = await forking;
  assert.equal(result.outcome, "complete");
  assert.ok(result.members.every((m) => cluster.machinesById.get(m.fork)?.phase === "running"), "the fork that was reported exists");
  assert.equal((await rig.coordinator().remove("one")).outcome, "removed");
  assert.equal(show(await rig.check()), "");
});

test("finding 4: the same for another process: only one that has ended for certain is taken from, or one that the operator says has ended and that is not seen to run", once, async () => {
  const rig = await Rig.group(make), limits = { ...SMALL, recovery: 300 };
  // A fork whose process stopped while the originals were paused. Who that process is, is then written in by hand.
  const death = new Death(rig.state, {});
  void rig.coordinator({ cloud: death.wrap(rig.cluster), onJournal: (j) => { if (j.state === "paused") (death as Any).die(); return death.onJournal(j); } }).fork({ group: "shop", name: "one" });
  rig.state = await death.dead;
  const HINT = /^whether process \d+, which was working on one, has ended cannot be seen from here: .*Nothing of one is touched, and originals of shop may be paused\. If that process has ended, run parallax recover --take-over$/;
  const untouched = async (how: Parameters<ReturnType<Rig["coordinator"]>["recover"]>[0], said: RegExp | undefined, what: string) => {
    const before = rig.cluster.log.length, [seen] = await rig.coordinator({ limits }).recover(how);
    assert.deepEqual([seen?.outcome, seen?.actions, seen?.errors.length], said ? ["attention", [], 1] : ["running", [], 0], what);
    if (said) assert.match(seen!.errors[0]!, said, what);
    assert.equal(rig.cluster.log.length, before, `${what}: nothing was asked of the cluster`);
    assert.ok(["alpha", "bravo", "carol", "delta"].every((name) => phase(rig, name) === "paused"), what);
    assert.deepEqual([journal(rig).outcome, journal(rig).state], ["running", "paused"], `${what}: its journal is as it was`);
    await assert.rejects(rig.coordinator({ limits }).fork({ group: "shop", name: "two" }), /another parallax process is working on group shop/, what);
  };
  // A process of this boot and namespace that runs.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    const running: Owner = { pid: child.pid!, started: `${PROCESSES.place()} ${readFileSync(`/proc/${child.pid}/stat`, "utf8").split(") ")[1]!.split(" ")[19]}` };
    ownedBy(rig, running);
    await untouched(undefined, undefined, "a process that runs");
    await untouched({ takeOver: true }, undefined, "one that is seen to run is not taken from, whatever is said");
    // The same process, where /proc does not say which boot this is: nobody knows whether it has ended.
    await blind(() => untouched(undefined, HINT, "a process that cannot be looked up"));
    // A process of another boot, or of another container, or one that an older parallax wrote down.
    for (const started of ["0000 pid:[0] 1", running.started.replace(/^\S+/, "another-boot"), running.started.replace(/pid:\[\d+\]/, "pid:[1]"), "written by an older parallax"]) {
      ownedBy(rig, { pid: child.pid!, started });
      await untouched(undefined, HINT, started);
    }
    // The operator says that it has ended.
    const [taken] = await rig.coordinator({ limits }).recover({ takeOver: true });
    assert.deepEqual([taken?.outcome, taken?.errors, taken?.doubts], ["attention", [], [UNRECORDED, ...NAMES.map((name) => left(rig, name))]]);
    // That it has ended does not make its pauses those of another run: that takes the other word.
    assert.ok(NAMES.every((name) => phase(rig, name) === "paused"));
    await rig.coordinator({ limits, exclusive: true }).recover();
    assert.ok(NAMES.every((name) => phase(rig, name) === "running"));
    await closed(rig, { limits });
  } finally {
    child.kill("SIGKILL");
  }
});

test("finding 5: the re-arms of a fork are counted also when fork() itself throws", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig;
  cluster.agents = { bravo: { opening: (arm) => (arm === 1 ? { SYN_SENT: 1 } : {}) } };
  // The fork is made, with one re-arm; then its lock cannot be given back, and fork() throws.
  const { lock } = Store.prototype;
  let failed = false;
  Store.prototype.lock = function (group, ...rest) {
    const release = lock.call(this, group, ...rest);
    return () => { release(); if (!failed && group === "shop") { failed = true; throw new Error("EIO"); } };
  };
  const outDir = directory(), c = rig.coordinator();
  try {
    const result = await runReliability({ coordinator: c, group: "shop", cloud: cluster, checks: { afterRemoval: async () => [] }, outDir, coordinatorState: rig.state, required: 1, maxAttempts: 1 });
    assert.ok(failed);
    const [attempt] = readFileSync(result.attemptsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    // It stays a failed attempt, and it has what the fork came to.
    assert.deepEqual([attempt.success, attempt.fork.outcome, attempt.fork.rearms.length, attempt.fork.operation], [false, "attention", 1, journal(rig, attempt.fork.fork).id]);
    assert.match(attempt.fork.errors.join(), /fork gave no result: .*EIO/);
    assert.deepEqual([result.summary.rearms, result.summary.successes, result.summary.met], [1, 0, false]);
    assert.equal((await recordLost(outDir, "shop", "rel", false, rig.state)).length, 1, "it is on record once, and nothing more is to be accounted for");
    assert.equal((await c.remove(attempt.fork.fork)).outcome, "removed");
  } finally {
    Store.prototype.lock = lock;
  }
  assert.equal(show(await rig.check()), "");
});

test("finding 6: a request that was given up before it was asked was never sent: a clear no, and no doubt", once, async () => {
  const rig = await Rig.group(make), cancel = new AbortController(), limits = { ...SMALL, request: 100, settle: 30 };
  // Cancelled while the journal that names the network is being written: the request that would follow is never begun.
  const result = await rig.fork("one", "rolled-back", { limits, onJournal: (j) => { if (j.owned.some((o) => o.state === "asked")) cancel.abort(); } }, cancel.signal);
  assert.deepEqual([result!.outcome, result!.cancelled, result!.doubts, result!.left], ["rolled-back", true, undefined, []]);
  assert.equal(rig.cluster.log.filter((r) => r.method === "createNetwork").length, 0);
  assert.deepEqual(journal(rig).owned.map((o) => o.state), ["gone"]);
  assert.deepEqual(await rig.coordinator({ limits }).recover(), []);
  // The same at every later one: here at the pauses.
  const other = await Rig.group(make), stop = new AbortController();
  const second = await other.fork("one", "rolled-back", { limits, onJournal: (j) => { if (j.pauseAsked) stop.abort(); } }, stop.signal);
  assert.deepEqual([second!.cancelled, second!.doubts, other.cluster.log.filter((r) => r.method === "pause").length], [true, undefined, 0]);
  assert.equal(show(await rig.check()) + show(await other.check()), "");
});

// ------------------------------------------------------------ what follows from the rule, and where it ends

test("nothing is asked for whose intent is not on disk: no pause, no Arm, nothing made", once, async () => {
  for (const [what, method, on] of [
    ["the pause", "pause", (j: Journal) => j.pauseAsked], ["the generation", "agent.Arm", (j: Journal) => j.generations.length > 0],
    ["the network", "createNetwork", (j: Journal) => j.owned.some((o) => o.kind === "network")], ["a point", "capture", (j: Journal) => j.owned.some((o) => o.kind === "point")],
    ["a disk", "copyDisk", (j: Journal) => j.owned.some((o) => o.kind === "disk")], ["a machine", "createFork", (j: Journal) => j.owned.some((o) => o.kind === "machine")],
  ] as const) {
    const rig = await Rig.group(make);
    // From the first journal that would have it, nothing can be written any more.
    const storage = breaking(rig.state, { what: "journal", when: "before", hits: (_n: number, j: Journal) => on(j) } as Any);
    const result = await rig.fork("one");
    storage.heal();
    assert.notEqual(result?.outcome, "complete", what);
    assert.equal(rig.cluster.log.filter((r) => r.method === method).length, 0, `${what} was not on disk, and ${method} was asked for`);
    await rig.rest({}, true);
    assert.equal(show(await rig.check()), "", what);
  }
});

test("on the caller's word that nobody else pauses these machines, a pause without an answer that arrived is undone at once; it stays a doubt all the same", once, async () => {
  const rig = await Rig.group(make);
  rig.cluster.faults = [fault("late", at("pause", "bravo"), 40)];
  const result = await rig.fork("one", "attention", { exclusive: true });
  assert.deepEqual(result!.doubts, ["the pause of bravo: no answer"]);
  assert.deepEqual([phase(rig, "bravo"), resumes(rig, "bravo").length], ["running", 1]);
  const [seen] = await rig.coordinator({ exclusive: true }).recover();
  assert.deepEqual([seen?.outcome, seen?.actions, seen?.doubts], ["attention", [], [UNRECORDED]]);
  await closed(rig);
});

test("an original that is paused before the fork begins, or again after it was seen to run, is somebody else's: it is never resumed", once, async () => {
  const before = await Rig.group(make);
  before.cluster.byAnother("pause", before.world.ids["alpha"]!);
  const refused = await before.fork("one", "rolled-back");
  assert.match(refused!.errors.join(), /alpha: it is paused, not running/);
  assert.deepEqual([refused!.reached, phase(before, "alpha"), before.cluster.log.filter((r) => r.method === "pause" || r.method === "resume").length], ["planned", "paused", 0]);

  // Alpha's pause was answered, it was resumed and seen to run; a resume of it had no answer, so the fork is not over. Then somebody else pauses alpha.
  const rig = await Rig.group(make), { cluster } = rig, limits = { ...SMALL, request: 100 };
  cluster.faults = [fault("refused", at("capture", "alpha")), fault("lost-after", at("resume", "alpha"))];
  const result = await rig.fork("one", "attention", { limits });
  assert.deepEqual([result!.doubts, phase(rig, "alpha"), journal(rig).paused], [["the resume of alpha: no answer"], "running", []]);
  cluster.byAnother("pause", rig.world.ids["alpha"]!);
  const asked = resumes(rig, "alpha").length, [seen] = await rig.coordinator({ limits }).recover();
  assert.deepEqual([seen?.outcome, seen?.actions, seen?.doubts], ["attention", [], [UNRECORDED, left(rig, "alpha")]]);
  assert.deepEqual([phase(rig, "alpha"), resumes(rig, "alpha").length], ["paused", asked]);
  // The operator has looked: it is somebody else's, and stays. The fork is over; nothing of it touches alpha again.
  const end = await rig.coordinator({ limits }).acknowledge("one", seen!.report);
  assert.deepEqual([end.outcome, end.actions], ["rolled-back", [`acknowledged: ${UNRECORDED}`, `acknowledged: ${left(rig, "alpha")}`]]);
  assert.deepEqual(await rig.coordinator({ limits }).recover(), []);
  assert.deepEqual([phase(rig, "alpha"), resumes(rig, "alpha").length], ["paused", asked]);
});

test("the limit: what arrives after the operator's word is not put right by parallax, and that is what the word says", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, alpha = rig.world.ids["alpha"]!, nets = cluster.nets.size;
  cluster.faults = [fault("never", at("pause", "alpha"))];
  await rig.fork("one", "attention");
  const end = await rig.coordinator().acknowledge("one");
  assert.deepEqual([end.outcome, end.actions], ["rolled-back", [`acknowledged: ${UNRECORDED}`]]);
  const j = journal(rig);
  assert.deepEqual([j.outcome, j.pauseAsked, j.paused, j.doubts, j.acknowledged?.doubts], ["rolled-back", false, [], undefined, [UNRECORDED]]);
  await assert.rejects(rig.coordinator().acknowledge("one"), /has nothing to acknowledge/);
  // The group is free again.
  await rig.coordinator().remove((await rig.fork("two", "complete"))!.fork);
  // The pause arrives now. No recovery has anything to do with it: `vx machine resume` is the operator's.
  cluster.byAnother("pause", alpha);
  assert.deepEqual(await rig.coordinator().recover(), []);
  assert.deepEqual(await rig.coordinator({ exclusive: true }).recover(), []);
  assert.deepEqual([phase(rig, "alpha"), resumes(rig, "alpha").length], ["paused", 1], "the one resume is that of the fork two");
  cluster.byAnother("resume", alpha);

  // A thing whose making had no answer is looked for at every later recovery all the same, and said when it has come.
  const other = await Rig.group(make);
  other.cluster.faults = [fault("never", at("createNetwork"))];
  await other.fork("one", "attention");
  assert.equal((await other.coordinator().acknowledge("one")).outcome, "rolled-back");
  assert.deepEqual(await other.coordinator().recover(), []);
  const o = journal(other);
  other.cluster.addNetwork("one-network", "10.70.0.0/24", [o.tag], { "parallax-operation": o.id, "parallax-key": "network" });
  const [marked] = await other.coordinator().recover();
  assert.deepEqual([marked?.before, marked?.outcome, marked?.actions], ["rolled-back", "attention", []]);
  assert.match(marked!.errors.join(), NOT_ADOPTED);
  assert.equal(other.cluster.nets.size, nets + 1);
  const [found] = await other.coordinator({ adopt: true }).recover();
  assert.deepEqual([found?.before, found?.outcome, found?.actions, found?.doubts], ["attention", "rolled-back", ["removed network"], undefined]);
  assert.equal(other.cluster.nets.size, nets);
  assert.equal(show(await rig.check()) + show(await other.check()), "");
});

test("acknowledge closes nothing while something is wrong, and nothing that is not open", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, limits = { ...SMALL, recovery: 300 };
  await assert.rejects(rig.coordinator().acknowledge("one"), /has nothing to acknowledge/);
  await rig.fork("one", "complete");
  await assert.rejects(rig.coordinator().acknowledge("one"), /has nothing to acknowledge/, "a fork that is up");
  await rig.coordinator().remove("one");
  // A fork whose pause had no answer, and whose network cannot be removed.
  cluster.faults = [fault("never", at("pause", "alpha")), { kind: "refused", ms: 0, fired: false, hits: (r) => r.method === "removeNetwork" }];
  await rig.fork("two", "attention", { limits });
  const kept = await rig.coordinator({ limits }).acknowledge("two");
  assert.equal(kept.outcome, "attention");
  assert.match(kept.errors.join(), /network.*injected/);
  assert.deepEqual([kept.doubts, journal(rig, "two").acknowledged, journal(rig, "two").pauseAsked], [[UNRECORDED], undefined, true]);
  cluster.faults = [];
  await closed(rig, { limits }, "two");
});

test("acknowledge does not close over a paused original that it is the first to report", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, alpha = rig.world.ids["alpha"]!;
  cluster.faults = [fault("never", at("pause", "alpha"))];
  const result = await rig.fork("one", "attention");
  assert.deepEqual(result!.doubts, ["the pause of alpha: no answer"]);
  // The pause arrives before the operator says anything, and nobody has reported it yet.
  cluster.byAnother("pause", alpha);
  const first = await rig.coordinator().acknowledge("one");
  assert.deepEqual([first.outcome, first.errors, first.doubts], ["attention", [], [UNRECORDED, left(rig, "alpha")]]);
  assert.match(first.report ?? "", /^[0-9a-f]{8}$/);
  assert.deepEqual(first.actions, [`not closed: originals are paused, and the report that says so was not named. Look at them; then acknowledge ${first.report}`]);
  assert.deepEqual([journal(rig).outcome, journal(rig).acknowledged, journal(rig).pauseAsked, phase(rig, "alpha"), resumes(rig, "alpha").length], ["attention", undefined, true, "paused", 0]);
  await assert.rejects(rig.coordinator().fork({ group: "shop", name: "two" }), /fork one of shop was not finished; run parallax recover first, and then parallax acknowledge one/);
  // Now it was reported. The operator may say that it is theirs to deal with, or that nobody else pauses these machines.
  const other = await Rig.group(make);
  other.cluster.faults = [fault("never", at("pause", "alpha"))];
  await other.fork("one", "attention");
  other.cluster.byAnother("pause", other.world.ids["alpha"]!);
  const told = await other.coordinator().acknowledge("one");
  assert.equal(told.outcome, "attention");
  // Neither to say it twice nor to name another report closes it: only the one that was shown to somebody.
  for (const wrong of [undefined, "00000000"]) assert.equal((await other.coordinator().acknowledge("one", wrong)).outcome, "attention");
  const second = await other.coordinator().acknowledge("one", told.report);
  assert.deepEqual([second.outcome, second.actions, phase(other, "alpha")], ["rolled-back", [`acknowledged: ${UNRECORDED}`, `acknowledged: ${left(other, "alpha")}`], "paused"]);
  const [worded] = await rig.coordinator({ exclusive: true }).recover();
  assert.deepEqual([worded?.outcome, worded?.actions, phase(rig, "alpha")], ["attention", ["resumed alpha"], "running"]);
  await closed(rig);
});

test("two forks of one group at once: one is made, the other is refused before anything is asked", once, async () => {
  const rig = await Rig.group(make);
  const both = await Promise.allSettled(["one", "two"].map((name) => rig.coordinator().fork({ group: "shop", name })));
  assert.equal(both.filter((b) => b.status === "fulfilled" && b.value.outcome === "complete").length, 1, JSON.stringify(both));
  assert.match(String((both.find((b) => b.status === "rejected") as PromiseRejectedResult).reason), /another parallax process is working on group shop/);
  assert.equal(rig.cluster.log.filter((r) => r.method === "pause").length, 4);
});

test("a recovery of a fork whose process died says what it cannot know, according to how far the journal has it", once, async () => {
  for (const [state, doubts, word] of [
    ["armed", undefined, false], // no pause was to be asked yet, and the agents know the generation: nothing is in doubt
    ["pausing", [UNRECORDED], false], // a pause may be on its way, or none
    ["paused", [UNRECORDED], false], // every pause was answered and is on record, and is another run's all the same: the originals are left as they are
    ["resuming", [UNRECORDED], false], // so they are where the claims were given up before the resumes, of which none may have been asked
  ] as const) {
    const rig = await Rig.group(make), death = new Death(rig.state, {});
    void rig.coordinator({ cloud: death.wrap(rig.cluster), onJournal: (j) => { if (j.state === state) (death as Any).die(); return death.onJournal(j); } }).fork({ group: "shop", name: "one" });
    rig.state = await death.dead;
    const [seen] = await rig.coordinator({ alive }).recover();
    const stay = state === "paused" || state === "resuming";
    assert.deepEqual([seen?.outcome, seen?.errors, seen?.doubts], [doubts ? "attention" : "rolled-back", [], stay ? [...doubts!, ...NAMES.map((name) => left(rig, name))] : doubts], state);
    assert.ok(NAMES.every((name) => phase(rig, name) === (stay ? "paused" : "running")), state);
    assert.equal((await rig.rest({ alive }, true)).length > 0, doubts !== undefined || word, state);
    assert.equal(show(await rig.check()), "", state);
  }
  // Dead after its pauses arrived and before a journal had their answers: then nothing on record says whose pauses these are.
  const rig = await Rig.group(make), death = new Death(rig.state, {});
  let answered = 0;
  rig.cluster.onEnd.push((r) => { if (r.method === "pause" && r.ok && ++answered === 4) (death as Any).die(); });
  void rig.coordinator({ cloud: death.wrap(rig.cluster), onJournal: death.onJournal }).fork({ group: "shop", name: "one" });
  rig.state = await death.dead;
  await rig.cluster.quiesce();
  const [seen] = await rig.coordinator({ alive }).recover();
  assert.deepEqual([seen?.outcome, seen?.errors, seen?.actions.filter((a) => a.startsWith("resumed"))], ["attention", [], []]);
  assert.deepEqual(seen?.doubts, [UNRECORDED, ...["alpha", "bravo", "carol", "delta"].map((name) => left(rig, name))]);
  assert.ok(["alpha", "bravo", "carol", "delta"].every((name) => phase(rig, name) === "paused" && resumes(rig, name).length === 0));
  const [worded] = await rig.coordinator({ alive, exclusive: true }).recover();
  assert.deepEqual([worded?.outcome, worded?.doubts], ["attention", [UNRECORDED]]);
  assert.ok(["alpha", "bravo", "carol", "delta"].every((name) => phase(rig, name) === "running"));
  await closed(rig, { alive });
});
