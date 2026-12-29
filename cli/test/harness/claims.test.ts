// The eleven findings of the review of 3add957, each as a test that fails there. Numbers 8, 10 and 11 are in evidence.test.ts and live.test.ts, since they
// are of the judge and of the live runner. What is common to the others: a claim, to a pause or to a thing, is only as good as what is on disk of it.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { readAttemptsFile, recordLost, runReliability, summarizeAttempts, type AttemptRecord } from "../../../bench/reliability.ts";
import { VirtaxCloud } from "../../src/cloud.ts";
import { Store } from "../../src/store.ts";
import type { Journal, NewFork, Setup } from "../../src/types.ts";
import { journals } from "../fake/check.ts";
import { at, DEAD_PID, Death, fault, successor } from "../fake/faults.ts";
import { breaking } from "../fake/storage.ts";
import { directory, leftPaused, load, NOT_ADOPTED, once, Rig, show, SMALL } from "../fake/support.ts";

type Any = any; // eslint-disable-line -- a death is brought about from outside
const make = await load();
const alive: NonNullable<Setup["alive"]> = (owner) => owner.pid !== DEAD_PID;
const limits = { ...SMALL, settle: 15 };
const phase = (rig: Rig, name: string) => rig.cluster.machinesById.get(rig.world.ids[name]!)!.phase;
const asked = (rig: Rig, method: string, member?: string) => rig.cluster.log.filter((r) => r.method === method && (member === undefined || r.member === member));
const journal = (rig: Rig, fork = "one") => journals(rig.state).find((j) => j.fork === fork)!;
/** Another's network with the marks of an operation, as a copy of it would have. */
const lookalike = (rig: Rig, j: Journal) => rig.cluster.addNetwork("one-network", "10.90.0.0/24", [j.tag], { "parallax-operation": j.id, "parallax-key": "network" });

test("1: an original that somebody else resumed and paused again during the barrier is not resumed: the fork ends, and says so", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, id = rig.world.ids["alpha"]!;
  let resumed = false, seen = false;
  cluster.onEnd.push((r) => {
    if (!resumed || seen || r.method !== "machine" || r.target !== id || (r.answer as Any)?.phase !== "running" || (r.answer as Any)?.wanted !== "running") return;
    seen = true;
    cluster.byAnother("pause", id);
  });
  const result = await rig.fork("one", "attention", { limits, onJournal: (j) => {
    if (resumed || j.state !== "pausing" || j.paused?.length !== 4) return;
    cluster.byAnother("resume", id);
    resumed = true;
  } });
  assert.ok(seen, "it was read as running, and paused again after that");
  assert.match(result!.errors.join("; "), /alpha.*somebody else resumed it/);
  assert.deepEqual(result!.doubts, [leftPaused("alpha", id)]);
  assert.deepEqual([asked(rig, "capture").length, asked(rig, "resume", "alpha").length, phase(rig, "alpha")], [0, 0, "paused"]);
  assert.ok(["bravo", "carol", "delta"].every((name) => phase(rig, name) === "running"));
  assert.equal(show(await rig.check({ attention: true })), "");
});

for (const restart of [false, true]) test(`2: a claim that ended is not found again on disk, whatever could not be written after${restart ? ", nor by a successor" : ""}`, once, async () => {
  const rig = await Rig.group(make), id = rig.world.ids["alpha"]!;
  const storage = breaking(rig.state, { what: "journal", when: "before", hits: (_n: number, j: Journal) => j.state === "resumed" || j.errors.length > 0 } as Any);
  const first = await rig.fork("one", "attention", { limits });
  storage.heal();
  assert.ok(storage.seen.hit);
  assert.match(first!.errors.join(), /EIO/);
  assert.equal(phase(rig, "alpha"), "running", "its resume was answered, and it was read as running");
  // The claims were gone from the disk before the first resume was asked for: what cannot be written after that cannot bring them back.
  assert.deepEqual(journal(rig).paused, []);
  if (restart) rig.state = successor(rig.state);
  rig.cluster.byAnother("pause", id);
  const before = asked(rig, "resume", "alpha").length, [next] = await rig.coordinator({ limits, alive }).recover();
  assert.deepEqual([next?.outcome, next?.actions.filter((a) => a.startsWith("resumed")), next?.doubts?.includes(leftPaused("alpha", id))], ["attention", [], true]);
  assert.deepEqual([phase(rig, "alpha"), asked(rig, "resume", "alpha").length], ["paused", before]);
  assert.equal(show(await rig.check({ attention: true })), "");
});

for (const restart of [false, true]) test(`2: a claim whose end was seen and could not be written is used by nobody (${restart ? "a successor" : "a later run of the same process"})`, once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, id = rig.world.ids["alpha"]!;
  // Somebody else resumes alpha, which is read; from then on nothing can be written; and somebody else pauses it.
  let resumed = false, seen = false;
  const storage = breaking(rig.state, { what: "journal", when: "before", hits: () => seen } as Any);
  cluster.onEnd.push((r) => {
    if (!resumed || seen || r.method !== "machine" || r.target !== id || (r.answer as Any)?.wanted !== "running") return;
    seen = true;
    cluster.byAnother("pause", id);
  });
  await rig.fork("one", "attention", { limits: { ...limits, recovery: 300 }, onJournal: (j) => {
    if (resumed || j.state !== "pausing" || j.paused?.length !== 4) return;
    cluster.byAnother("resume", id);
    resumed = true;
  } });
  storage.heal();
  assert.ok(seen && storage.seen.hit);
  assert.ok(journal(rig).paused!.includes("alpha"), "the journal still has the claim, which had ended");
  if (restart) rig.state = successor(rig.state);
  const before = asked(rig, "resume").length;
  for (const time of [1, 2]) {
    const [next] = await rig.coordinator({ limits, alive }).recover();
    assert.deepEqual([next?.outcome, next?.doubts?.includes(leftPaused("alpha", id)), phase(rig, "alpha"), asked(rig, "resume").length], ["attention", true, "paused", before], String(time));
  }
  assert.equal(show(await rig.check({ attention: true })), "");
});

test("2: no resume is asked for while its claim cannot be given up on disk; a later run does not take the claim over, and resumes on the operator's word", once, async () => {
  const rig = await Rig.group(make);
  const storage = breaking(rig.state, { what: "journal", when: "before", hits: (_n: number, j: Journal) => j.pauseAsked && j.paused!.length < 4 && j.state !== "pausing" } as Any);
  const first = await rig.fork("one", "attention", { limits: { ...limits, recovery: 300 } });
  storage.heal();
  assert.match(first!.errors.join("; "), /the end of the claim to the pause could not be written/);
  assert.equal(asked(rig, "resume").length, 0);
  assert.deepEqual([...journal(rig).paused!].sort(), ["alpha", "bravo", "carol", "delta"]);
  const [next] = await rig.coordinator({ limits }).recover();
  assert.deepEqual([next?.outcome, asked(rig, "resume").length], ["attention", 0]);
  for (const name of ["alpha", "bravo", "carol", "delta"]) assert.ok(next!.doubts!.includes(leftPaused(name, rig.world.ids[name]!)));
  await rig.coordinator({ limits, exclusive: true }).recover();
  assert.ok(["alpha", "bravo", "carol", "delta"].every((name) => phase(rig, name) === "running" && asked(rig, "resume", name).length === 1));
  await rig.rest({}, true);
  assert.equal(show(await rig.check()), "");
});

for (const lost of [false, true]) test(`3: a thing whose ID is not on disk is not removed, so its successor finds no other in its place (the making was ${lost ? "not " : ""}answered)`, once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, before = cluster.nets.size;
  if (lost) cluster.faults = [fault("lost-after", at("createNetwork"))];
  const storage = breaking(rig.state, { what: "journal", when: "before", hits: (_n: number, j: Journal) => j.owned.some((o) => o.id !== null) } as Any);
  const result = await rig.fork("one", "attention", { limits: { ...limits, recovery: 400 }, adopt: true });
  storage.heal();
  assert.ok(storage.seen.hit);
  assert.deepEqual([asked(rig, "removeNetwork").length, cluster.nets.size], [0, before + 1], "it stays: nobody has written down which one it is");
  assert.ok(result!.left.length > 0 && result!.errors.length > 0);
  // The process has died; somebody copies the marks. There are two now, and which is ours nobody can say: neither is removed, whatever is said.
  rig.state = successor(rig.state);
  const copy = lookalike(rig, journal(rig));
  for (const adopt of [false, true]) {
    const [next] = await rig.coordinator({ limits, alive, adopt }).recover();
    assert.equal(next?.outcome, "attention");
    assert.deepEqual([asked(rig, "removeNetwork").length, cluster.nets.has(copy.id)], [0, true]);
  }
});

test("3: one thing with the marks and no answer is not removed on its marks; on the operator's word it is, once, and what comes after it stays", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, before = cluster.nets.size;
  cluster.faults = [fault("lost-after", at("createNetwork"))];
  const result = await rig.fork("one", "attention", { limits });
  assert.match(result!.errors.join(), NOT_ADOPTED);
  assert.equal(asked(rig, "removeNetwork").length, 0);
  const [next] = await rig.coordinator({ limits, adopt: true }).recover();
  assert.deepEqual([next?.outcome, next?.actions, cluster.nets.size], ["rolled-back", ["removed network"], before]);
  const copy = lookalike(rig, journal(rig));
  for (const adopt of [false, true]) await rig.coordinator({ limits, adopt }).recover();
  assert.ok(cluster.nets.has(copy.id));
});

for (const when of ["before", "after"] as const) test(`4: what was never asked for, because its intent could not be written (${when} it was there), is not looked for: a lookalike stays`, once, async () => {
  const rig = await Rig.group(make);
  let copy: { id: string } | undefined;
  const storage = breaking(rig.state, { what: "journal", when, hits: (_n: number, j: Journal) => {
    if (copy || !j.owned.some((o) => o.state === "asked")) return false;
    copy = lookalike(rig, j);
    return true;
  } } as Any);
  const result = await rig.fork("one", "rolled-back", { limits, adopt: true });
  storage.heal();
  assert.deepEqual([asked(rig, "createNetwork").length, asked(rig, "removeNetwork").length, result!.left], [0, 0, []]);
  assert.deepEqual(journal(rig).owned.map((o) => [o.id, o.state]), [[null, "gone"]], "on record as never made");
  assert.deepEqual(await rig.coordinator({ limits, adopt: true }).recover(), []);
  assert.ok(rig.cluster.nets.has(copy!.id));
});

test("5: acknowledge does not close over a paused original that only an interrupted recovery had found", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, id = rig.world.ids["alpha"]!;
  cluster.faults = [fault("lost-before", at("pause", "alpha"))];
  const first = await rig.fork("one", "attention", { limits });
  assert.deepEqual([first!.doubts, first!.report], [["the pause of alpha: no answer"], undefined]);
  cluster.byAnother("pause", id);
  // The recovery finds alpha paused, writes it down, and dies before it has said so to anybody.
  const death = new Death(rig.state, {});
  let returned = false;
  void rig.coordinator({ limits, cloud: death.wrap(cluster), onJournal: (j) => { if (j.doubts?.some((d) => d.includes("not resumed"))) (death as Any).die(); return death.onJournal(j); } }).recover().then(() => (returned = true));
  rig.state = await death.dead;
  assert.ok(journal(rig).doubts!.includes(leftPaused("alpha", id)), "it is on disk");
  const c = rig.coordinator({ limits, alive }), told = await c.acknowledge("one");
  assert.deepEqual([returned, told.outcome, told.doubts?.includes(leftPaused("alpha", id)), journal(rig).acknowledged], [false, "attention", true, undefined]);
  assert.match(told.actions.join(), new RegExp(`not closed: .*acknowledge ${told.report}`));
  // A second original is paused after that: the report that was given does not name it, and closes nothing.
  cluster.byAnother("pause", rig.world.ids["bravo"]!);
  const more = await c.acknowledge("one", told.report);
  assert.deepEqual([more.outcome, more.report !== told.report, journal(rig).acknowledged], ["attention", true, undefined]);
  assert.equal((await c.acknowledge("one", more.report)).outcome, "rolled-back");
  assert.deepEqual([phase(rig, "alpha"), phase(rig, "bravo"), asked(rig, "resume", "alpha").length], ["paused", "paused", 0]);
});

for (const mode of ["cancel", "timeout"] as const) test(`6: what the adapter reads before it asks for a machine is no part of the request: ${mode} there asks for nothing and leaves no doubt`, once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, abort = new AbortController();
  let reads = 0, created = 0;
  const wanted = new Map<string, NewFork>(), prepare = cluster.prepareFork.bind(cluster), create = cluster.createFork.bind(cluster);
  const client = {
    point: { get: async (id: string) => {
      reads += 1;
      if (mode === "cancel") queueMicrotask(() => abort.abort());
      await sleep(mode === "timeout" ? 210 : 10);
      return { kind: "oci", id };
    } },
    image: { point: async (point: Any) => point },
    machine: { device: { block: (b: Any) => b, net: (n: Any) => n }, create: async () => { created += 1; return { id: "mch_never" }; } },
  };
  const adapter = new VirtaxCloud(client as Any);
  cluster.prepareFork = (fork, call) => { wanted.set(fork.point, fork); return adapter.prepareFork(fork, call); };
  cluster.createFork = async (prepared, mark, call) => {
    const id = await adapter.createFork(prepared, mark, call);
    assert.fail(`asked for ${id}`);
  };
  const result = await rig.fork("one", "rolled-back", { limits: { ...limits, request: 150, create: 300 } }, abort.signal);
  await sleep(240);
  assert.ok(reads > 0);
  assert.deepEqual([created, result!.cancelled, result!.doubts, result!.left], [0, mode === "cancel", undefined, []]);
  assert.ok(journal(rig).owned.filter((o) => o.kind === "machine").every((o) => o.id === null && o.state === "gone"));
  assert.deepEqual(await rig.coordinator({ limits }).recover(), []);
  Object.assign(cluster, { prepareFork: prepare, createFork: create });
  assert.equal(show(await rig.check()), "");
});

test("6: once a machine was asked for, a cancel waits for the answer, and one without an answer is a doubt", once, async () => {
  const rig = await Rig.group(make), abort = new AbortController(), short = { ...limits, request: 150 };
  rig.cluster.faults = [fault("never", at("createFork", "alpha"))];
  rig.cluster.onStart.push((r) => { if (r.method === "createFork") abort.abort(); });
  const result = await rig.fork("one", "attention", { limits: short }, abort.signal);
  assert.equal(result!.cancelled, true);
  assert.match(result!.doubts!.join(), /the making of machine-alpha: no answer/);
});

for (const scenario of ["new-threw", "old-counted", "runner-died", "unreadable", "note-lost", "never-began"] as const) test(`7: re-arms are those of the attempt's own operation, not of one with the same name: ${scenario}`, once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, outDir = directory(), c = rig.coordinator({ limits });
  cluster.agents = { bravo: { opening: (n: number) => (n === (scenario === "old-counted" ? 1 : 2) ? { SYN_SENT: 1 } : {}) } };
  const older = await c.fork({ group: "shop", name: "rel-1" });
  if (scenario !== "old-counted") await c.remove("rel-1");
  let records: readonly AttemptRecord[];
  if (scenario === "new-threw" || scenario === "old-counted") {
    const { lock } = Store.prototype;
    Store.prototype.lock = function (group, ...rest) {
      const release = lock.call(this, group, ...rest);
      return () => { release(); if (group === "shop" && scenario === "new-threw") throw new Error("EIO"); };
    };
    try {
      const run = await runReliability({ coordinator: c, group: "shop", cloud: cluster, checks: { afterRemoval: async () => [] }, outDir, coordinatorState: rig.state, required: 1, maxAttempts: 1 });
      records = await readAttemptsFile(run.attemptsPath);
      assert.equal(run.summary.rearms, scenario === "new-threw" ? 1 : 0);
    } finally {
      Store.prototype.lock = lock;
    }
  } else {
    // The runner's process dies while the originals are paused: all it leaves is the operation that it was told, and the journal.
    const attempt = join(outDir, "attempts/attempt-0001"), death = new Death(rig.state, {});
    mkdirSync(attempt, { recursive: true });
    const begun = (operation: string | null) => writeFileSync(join(attempt, "operation.json"), JSON.stringify({ version: 1, attempt: 1, fork: "rel-1", operation }));
    begun(null); // as the runner notes it when the attempt begins
    if (scenario !== "never-began") {
      void rig.coordinator({ limits, cloud: death.wrap(cluster), onJournal: (j) => { if (j.state === "paused") (death as Any).die(); return death.onJournal(j); } }).fork({ group: "shop", name: "rel-1", begun });
      rig.state = await death.dead;
      const own = journals(rig.state).find((j) => j.id !== older.operation)!;
      assert.equal(JSON.parse(readFileSync(join(attempt, "operation.json"), "utf8")).operation, own.id, "it was told before anything was asked");
      if (scenario === "unreadable") writeFileSync(join(rig.state, "operations", `${own.id}.json`), "{");
      // The note is lost, with the re-arm that its operation made: nothing may be said of how many there were.
      if (scenario === "note-lost") rmSync(join(attempt, "operation.json"));
    }
    records = await recordLost(outDir, "shop", "rel", true, rig.state);
  }
  const [record] = records, newer = scenario === "unreadable" ? [] : journals(rig.state).filter((j) => j.id !== older.operation && j.fork === "rel-1");
  assert.equal(record!.success, false);
  assert.notEqual(record!.fork.operation, older.operation);
  if (scenario === "unreadable" || scenario === "note-lost") {
    assert.match(record!.unaccounted ?? "", scenario === "unreadable" ? /the journal of op-/ : /operation\.json is not there/);
    assert.match(record!.reasons.join(), /its re-arms are not known/);
    const summary = summarizeAttempts(records);
    assert.deepEqual([summary.unaccounted, summary.rearms], [[1], 0], "published as not known, and not counted as none");
    if (scenario === "note-lost") assert.equal(newer[0]!.generations.length, 2, "there was a re-arm, and the record does not say that there was none");
  } else if (scenario === "never-began") {
    // The note says that no operation had been told: the coordinator asks for nothing before that note is replaced, so none is a count.
    assert.deepEqual([record!.fork.operation, record!.fork.rearms.length, record!.unaccounted, newer.length], ["unknown", 0, undefined, 0]);
  } else {
    assert.deepEqual([older.rearms.length, record!.fork.rearms.length, record!.unaccounted], scenario === "old-counted" ? [1, 0, undefined] : [0, 1, undefined]);
    assert.equal(record!.fork.rearms.length, Math.max(0, (newer[0]?.generations.length ?? 1) - 1));
  }
});

test("9: two groups that choose the same free range at once each ask for the next one under a key of its own", once, async () => {
  const rig = new Rig(make), { ids } = rig.world, { cluster } = rig;
  cluster.connections.splice(1, 2);
  for (const [group, members] of [["left", ["alpha", "bravo"]], ["right", ["carol", "delta"]]] as const) await rig.coordinator().createGroup(group, Object.fromEntries(members.map((m) => [m, ids[m]!])));
  const networks = cluster.networks.bind(cluster);
  let entered = 0, release!: () => void;
  const both = new Promise<void>((yes) => (release = yes));
  cluster.networks = async (call) => {
    const read = await networks(call);
    if (++entered === 2) release();
    await both;
    return read;
  };
  const results = await Promise.all(["left", "right"].map((group) => rig.coordinator().fork({ group, name: group })));
  assert.deepEqual(results.map((r) => r.outcome), ["complete", "complete"]);
  const requests = asked(rig, "createNetwork").map((r) => `${(r.args as Any).tag} ${(r.args as Any).key}`);
  assert.ok(requests.length > 2, "one of them was refused the range, and asked for another");
  assert.equal(new Set(requests).size, requests.length, requests.join(", "));
  for (const j of journals(rig.state)) assert.equal(new Set(j.owned.map((o) => o.key)).size, j.owned.length);
  for (const fork of ["left", "right"]) assert.equal((await rig.coordinator().remove(fork)).outcome, "removed");
  assert.deepEqual((await rig.check()).filter((v) => /inv1[01]/.test(v.check)), []);
});
