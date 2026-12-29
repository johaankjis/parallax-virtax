// A removal that the cluster refuses for a moment and then does is a removal that worked: the fork counts, and the refusal stays on record. One that is
// refused and not shown to have gone by a later request does not count. And the time that a fork took is that of the event that says it is complete.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { coordinatorProblems } from "../../../bench/evidence.ts";
import { recheck, runReliability, type ReliabilityChecks } from "../../../bench/reliability.ts";
import { Operation } from "../../src/operation.ts";
import type { Event, ForkResult } from "../../src/types.ts";
import type { Request } from "../fake/cluster.ts";
import { at, fault } from "../fake/faults.ts";
import type { Fault } from "../fake/faults.ts";
import { load, once, Rig, show, SMALL } from "../fake/support.ts";

const make = await load();
const file = (rig: Rig, fork: ForkResult) => join(rig.state, "evidence", fork.operation, "events.jsonl");
const read = (rig: Rig, fork: ForkResult) => readFileSync(file(rig, fork), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as Event);
const write = (rig: Rig, fork: ForkResult, all: readonly unknown[]) => writeFileSync(file(rig, fork), all.map((e) => JSON.stringify(e) + "\n").join(""));
const removal = (all: readonly Event[], id: string) => all.slice(all.findIndex((e) => e.what === "complete") + 1).filter((e) => e.type === "call" && e.id === id).map((e) => `${e.what}: ${e.outcome}`);
/** A fork that is removed, with these faults in its removal. */
async function removed(faults: () => Fault[]) {
  const rig = await Rig.group(make), fork = (await rig.fork("one", "complete"))!;
  rig.cluster.faults = faults();
  const answer = await rig.coordinator().remove("one");
  assert.deepEqual([answer.outcome, answer.errors, answer.doubts], ["removed", [], undefined]);
  assert.equal(show(await rig.check()), "");
  return { rig, fork, all: read(rig, fork) };
}

for (const [method, what] of [["stop", "stop"], ["removeMachine", "remove machine"], ["removeDisk", "remove disk"], ["removePoint", "remove point"], ["removeNetwork", "remove network"]] as const) {
  test(`${what}: refused twice, then done: the fork is accepted, and both refusals are on record`, once, async () => {
    const { rig, fork, all } = await removed(() => { let id: string | undefined; const same = (r: Request) => r.method === method && (id ??= r.target) === r.target; return [fault("refused", same), fault("refused", same)]; });
    // While the machine stands, the cluster by itself refuses what the machine holds: its disk and the network.
    const refusals = all.filter((e) => e.outcome === "refused"), no = refusals.filter((e) => e.detail?.startsWith("injected: "));
    assert.equal(refusals.length > no.length, ["stop", "remove machine"].includes(what));
    assert.deepEqual(no.map((e) => [e.what, e.id, e.detail]), Array(2).fill([what, no[0]!.id, "injected: injected"]));
    const own = removal(all, no[0]!.id!), first = own.indexOf(`${what}: refused`);
    // Each time begins with the stop again.
    const before = what === "remove machine" ? ["look at: ok", "stop: ok", "look at: ok"] : ["look at: ok"];
    assert.deepEqual(own.slice(first - before.length, first + 3 + 2 * before.length), [...before, `${what}: refused`, ...before, `${what}: refused`, ...before, `${what}: ok`]);
    assert.deepEqual(await coordinatorProblems(rig.state, fork), []);
  });
}

test("a refusal beside a request that had no answer: accepted when the thing is missing after it", once, async () => {
  // The removal arrives, its answer does not, the disk is gone at the next look. Another disk is refused in the same pass.
  const { rig, fork, all } = await removed(() => [fault("lost-after", at("removeDisk", "*", 1)), fault("refused", at("removeDisk", "*", 2))]);
  assert.ok(all.some((e) => e.what === "remove disk" && e.outcome === "unknown") && all.some((e) => e.what === "remove disk" && e.outcome === "refused"));
  assert.deepEqual(await coordinatorProblems(rig.state, fork), []);
});

test("refused, then asked again without an answer, and then missing: accepted", once, async () => {
  const { rig, fork, all } = await removed(() => { let id: string | undefined; const same = (r: Request) => r.method === "removeDisk" && (id ??= r.target) === r.target; return [fault("refused", same), fault("lost-after", same)]; });
  const own = removal(all, all.find((e) => e.outcome === "refused")!.id!);
  assert.deepEqual(own, ["look at: ok", "remove disk: refused", "look at: ok", "remove disk: unknown", "look at: missing"]);
  assert.deepEqual(await coordinatorProblems(rig.state, fork), []);
});

test("a refusal without a removal that is shown to have worked is found", once, async (t) => {
  const { rig, fork, all } = await removed(() => [fault("refused", at("removeDisk", "*", 1))]);
  assert.deepEqual(await coordinatorProblems(rig.state, fork), []);
  const no = all.findIndex((e) => e.outcome === "refused"), id = all[no]!.id!, last = all.findLastIndex((e) => e.id === id && e.what === "remove disk"), look = all.findLastIndex((e, i) => i < last && e.id === id && e.what === "look at");
  assert.ok(no >= 0 && look > no && all[last]!.outcome === "ok");
  const changed = (what: string, change: (all: Event[]) => unknown[], found: RegExp) => t.test(what, async () => {
    write(rig, fork, change(structuredClone(all)));
    assert.match((await coordinatorProblems(rig.state, fork)).join("; "), found);
    write(rig, fork, all);
  });
  const but = (index: number, more: Partial<Event>) => (events: Event[]) => events.map((e, i) => (i === index ? { ...e, ...more } : e));
  await changed("it was never asked again", (events) => events.filter((_, i) => i !== last && i !== look), /does not show disk-\S+ \(\S+\) removed/);
  await changed("it was refused again, and that was the last of it", but(last, { outcome: "refused", detail: "disk-in-use: held" }), /does not show disk-\S+ \(\S+\) removed/);
  // Gone at the next look, though the only removal had been refused: something else removed it.
  await changed("it went without a request that could have removed it", (events) => but(look, { outcome: "missing", detail: "gone: gone" })(events).filter((_, i) => i !== last), /was refused, and not that it went by a later request/);
  // The one without an answer came before the refusal: nobody can say what removed it.
  await changed("only a request before the refusal had no answer", (events) => {
    const as = but(last, { outcome: "refused", detail: "disk-in-use: held" })(but(no, { outcome: "unknown", detail: "no answer" })(events));
    as.splice(last + 1, 0, { ...as[look]!, ms: as[last]!.ms, outcome: "missing", detail: "gone: gone" });
    return as;
  }, /was refused, and not that it went by a later request/);
  await changed("the second request was not asked right after a look", (events) => events.filter((_, i) => i !== look), /does not show disk-\S+ \(\S+\) removed/);
  // The good answer came first, the thing was there all the same, and the last that was heard is a no: what became of it is not known.
  await changed("it was refused after a removal with a good answer", (events) => {
    const { ms } = events[last]!;
    return events.toSpliced(last + 1, 0, { ...events[look]!, ms, took: 0 }, { ...events[no]!, ms, took: 0 });
  }, /does not show disk-\S+ \(\S+\) removed/);
  await changed("the refusal does not say what the cluster said", (events) => events.map((e, i) => { if (i === no) delete (e as { detail?: string }).detail; return e; }), /something in the removal that is none of it/);
  await changed("a look that was refused", but(look, { outcome: "refused", detail: "denied: denied" }), /something in the removal that is none of it/);
  await changed("the last listing was refused", (events) => but(events.findLastIndex((e) => e.what === "list owned"), { outcome: "refused", detail: "denied: denied" })(events), /something in the removal that is none of it/);
  // On the way to the fork a clear no is what it was: no success.
  await changed("a capture that was refused", (events) => but(events.findIndex((e) => e.what === "make point"), { outcome: "refused", detail: "not-ready: not yet" })(events), /"make point" \w+ ended with refused/);
  assert.deepEqual(await coordinatorProblems(rig.state, fork), []);
});

test("the runner counts a fork whose removal was refused once and then worked, and none whose removal never works", once, async () => {
  const checks: ReliabilityChecks = { afterRemoval: async () => [{ name: "stand-in", ok: true, detail: "", mandatory: true }] };
  const run = async (faults: (rig: Rig) => void) => {
    const rig = await Rig.group(make), outDir = mkdtempSync(join(tmpdir(), "parallax-refused-"));
    faults(rig);
    try {
      const { summary, records } = await runReliability({ coordinator: rig.coordinator({ limits: { ...SMALL, recovery: 300, request: 100 } }), cloud: rig.cluster, group: "shop", required: 2, maxAttempts: 2, handleSigint: false, outDir, coordinatorState: rig.state, checks });
      return { summary, records, again: await recheck({ outDir, coordinatorState: rig.state, checks, records, alone: true }) };
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  };
  // The sixth removal of a disk is the first of the second attempt: each fork has five.
  const passed = await run((rig) => { rig.cluster.faults = [fault("refused", at("removeDisk", "*", 6))]; });
  assert.deepEqual([passed.summary.successes, passed.summary.consecutive, passed.summary.met, passed.again], [2, 2, true, []]);
  const failed = await run((rig) => { rig.cluster.faults = Array.from({ length: 400 }, () => fault("refused", (r) => r.method === "removeNetwork")); });
  assert.deepEqual([failed.summary.successes, failed.summary.consecutive, failed.summary.met], [0, 0, false]);
  assert.notEqual(failed.records[0]?.removal?.outcome, "removed");
});

test("a process that stands still just before or after the fork is complete does not make its times contradict each other", once, async () => {
  const still = (ms: number) => { const until = performance.now() + ms; while (performance.now() < until); };
  const begin = Operation.prototype.begin, enter = Operation.prototype.enter;
  let hits = 0;
  Operation.prototype.begin = function (state) {
    if (state !== "complete") return begin.call(this, state);
    hits += 1;
    still(25);
    const ms = begin.call(this, state);
    still(25);
    return ms;
  };
  try {
    const rig = await Rig.group(make), fork = (await rig.fork("one", "complete"))!;
    await rig.coordinator().remove("one");
    assert.equal(hits, 1);
    assert.deepEqual(await coordinatorProblems(rig.state, fork), []);
    const all = read(rig, fork), complete = all.findIndex((e) => e.what === "complete"), ms = all[complete]!.ms;
    assert.equal(fork.timings.total, ms);
    assert.ok(fork.timings.healthy! <= ms - 24, "the pause lies between the two");
    // What the times say about each other is held as before.
    write(rig, fork, all.map((e, i) => (i === complete ? { ...e, ms: ms + 3 } : e)));
    assert.match((await coordinatorProblems(rig.state, fork)).join("; "), /the answer says in all/);
    write(rig, fork, all.map((e, i) => (i === complete ? { ...e, ms: all[complete - 1]!.ms - 1 } : e)));
    assert.match((await coordinatorProblems(rig.state, fork)).join("; "), /not in the order of their times/);
  } finally {
    Object.assign(Operation.prototype, { begin, enter });
  }
});
