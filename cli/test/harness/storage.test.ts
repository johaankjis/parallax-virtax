// Storage that fails at every write, alone and with the death of the process after it; and a resume without an answer, with a death at every step after it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { coordinatorProblems } from "../../../bench/evidence.ts";
import type { ForkResult, Setup } from "../../src/types.ts";
import { journals } from "../fake/check.ts";
import { at, DEAD_PID, Death, fault } from "../fake/faults.ts";
import type { Fault } from "../fake/faults.ts";
import { breaking } from "../fake/storage.ts";
import type { Broken } from "../fake/storage.ts";
import { NOT_ADOPTED, NOT_RESUMED, load, report, Rig, SMALL, sweep } from "../fake/support.ts";
import type { Violation } from "../fake/check.ts";

const make = await load();
const alive: NonNullable<Setup["alive"]> = (owner) => owner.pid !== DEAD_PID;
type Step = { journal?: number; request?: number; sent?: boolean };
const step = (p: Step) => (p.journal ? `journal write ${p.journal}` : `request ${p.request} ${p.sent ? "sent" : "not sent"}`);
const steps = (from: [number, number], to: [number, number]): Step[] => [
  ...Array.from({ length: to[0] - from[0] }, (_, n) => ({ journal: from[0] + n + 1 })),
  ...Array.from({ length: to[1] - from[1] }, (_, n) => [{ request: from[1] + n + 1, sent: false }, { request: from[1] + n + 1, sent: true }]).flat(),
];

/**
 * After recovery a journal is `complete` only if its fork is up; then that can be removed. In the end nothing is left. Where a write failed or a process died,
 * the journal is all that is known of the requests, and it never says that one was answered: what it allowed is then for the operator to take note of.
 */
async function settled(rig: Rig, how: Partial<Setup> = {}): Promise<Violation[]> {
  await rig.rest(how, true);
  for (const j of journals(rig.state).filter((one) => one.outcome === "complete")) {
    rig.up(j.result as ForkResult);
    await rig.bounded(rig.coordinator(how).remove(j.fork), "remove");
  }
  return rig.check();
}

test("sweep: every write of a journal or an event fails, once or from then on", async () => {
  const whole = async (rig: Rig) => {
    const fork = await rig.coordinator().fork({ group: "shop", name: "one" }).catch(() => undefined);
    const removed = fork?.outcome === "complete" ? await rig.coordinator().remove("one").catch(() => undefined) : undefined;
    return { fork, removed };
  };
  const probe = await Rig.group(make), { seen } = breaking(probe.state);
  assert.equal((await whole(probe)).removed?.outcome, "removed");
  const all = (["journal", "event"] as const).flatMap((what) => Array.from({ length: seen[what] }, (_, n) => n + 1).flatMap((n) =>
    (["before", "after"] as const).flatMap((when) => [false, true].map((on) => ({ what, n, when, on })))));
  const { failed } = await sweep("storage", all, (c) => `${c.what} ${c.n} ${c.when}${c.on ? ", and all after it" : ""}`, async ({ what, n, when, on }) => {
    const rig = await Rig.group(make), storage = breaking(rig.state, { what, when, hits: (m) => (on ? m >= n : m === n) });
    const { fork, removed } = await whole(rig);
    if (storage.seen.hit && fork?.outcome === "complete" && removed?.outcome === "removed") {
      rig.want("counted", (await coordinatorProblems(rig.state, fork)).length > 0, "it would count although a write failed");
    }
    if (fork?.outcome === "rolled-back" || removed?.outcome === "removed") {
      const on = rig.cluster.items(`parallax-${fork!.operation}`);
      rig.want("clean", on.length === 0, `${on.length} things are left after ${fork?.outcome}, ${removed?.outcome}`);
    }
    storage.heal();
    return settled(rig);
  });
  assert.equal(failed.length, 0, report(failed));
});

test("sweep: a write fails and the process dies later", async () => {
  // The write that forgets the pause on the way back is reached by a capture that is refused.
  const kinds: { name: string; faults: () => Fault[]; hits: Broken["hits"] }[] = [
    { name: "complete", faults: () => [], hits: (_n, j) => j!.outcome === "complete" },
    { name: "pausing", faults: () => [], hits: (_n, j) => j!.state === "pausing" },
    { name: "resumed", faults: () => [], hits: (_n, j) => j!.state === "resumed" },
    { name: "the way back", faults: () => [fault("refused", at("capture", "alpha"))], hits: (_n, j) => j!.errors.length > 0 },
  ];
  const run = async (kind: (typeof kinds)[number], when: Broken["when"], on: boolean, death?: Step) => {
    const rig = await Rig.group(make), first: { write: number; request: number } = { write: 0, request: 0 }, from = rig.cluster.log.length;
    let writes = 0, hit = false;
    rig.cluster.faults = kind.faults();
    const storage = breaking(rig.state, { what: "journal", when, hits: (n, j) => {
      const now = (on && hit) || (!hit && kind.hits(n, j));
      if (now && !hit) Object.assign(first, { write: writes, request: rig.cluster.log.length - from });
      hit ||= now;
      return now;
    } });
    const dying = new Death(rig.state, death ?? {});
    const forking = rig.coordinator({ cloud: dying.wrap(rig.cluster), onJournal: (j) => { writes += 1; return dying.onJournal(j); } }).fork({ group: "shop", name: "one" });
    const state = await Promise.race([dying.dead, forking.then(() => undefined, () => undefined)]);
    if (state) rig.state = state;
    else storage.heal();
    return { rig, from: [first.write, first.request] as [number, number], to: [writes, rig.cluster.log.length - from] as [number, number] };
  };
  // The cases are shared between processes as JSON, so they name their kind by its number.
  const all: { kind: number; when: Broken["when"]; on: boolean; death: Step }[] = [];
  for (const kind of kinds.keys()) for (const when of ["before", "after"] as const) for (const on of [false, true]) {
    const { from, to } = await run(kinds[kind]!, when, on);
    all.push(...steps(from, to).map((death) => ({ kind, when, on, death })));
  }
  const { failed } = await sweep("storage and death", all, (c) => `${kinds[c.kind]!.name} ${c.when}${c.on ? ", and all after it" : ""}, dead at ${step(c.death)}`, async ({ kind, when, on, death }) =>
    settled((await run(kinds[kind]!, when, on, death)).rig, { alive }));
  assert.equal(failed.length, 0, report(failed));
});

test("sweep: a resume has no answer and the process dies; no recovery reports the end, only the operator's word does", async () => {
  const limits = { ...SMALL, request: 100, settle: 300 };
  const kinds: { name: string; faults: () => Fault[] }[] = [
    { name: "on the way forward", faults: () => [fault("late", at("resume", "alpha"), 120)] },
    { name: "on the way back", faults: () => [fault("refused", at("capture", "bravo")), fault("late", at("resume", "alpha"), 120)] },
  ];
  const run = async (kind: (typeof kinds)[number], death?: Step) => {
    const rig = await Rig.group(make), from = rig.cluster.log.length;
    rig.cluster.faults = kind.faults();
    let writes = 0, first: [number, number] | undefined;
    rig.cluster.onStart.push((r) => { if (r.method === "resume") first ??= [writes, rig.cluster.log.length - from - 1]; });
    const dying = new Death(rig.state, death ?? {});
    const forking = rig.coordinator({ limits, cloud: dying.wrap(rig.cluster), onJournal: (j) => { writes += 1; return dying.onJournal(j); } }).fork({ group: "shop", name: "one" });
    const state = await Promise.race([dying.dead, forking.then(() => undefined, () => undefined)]);
    if (state) rig.state = state;
    return { rig, from: first ?? [0, 0] as [number, number], to: [writes, rig.cluster.log.length - from] as [number, number] };
  };
  const all: { kind: number; death: Step }[] = [];
  for (const kind of kinds.keys()) {
    const { from, to } = await run(kinds[kind]!);
    assert.ok(from[1] > 0);
    all.push(...steps(from, to).map((death) => ({ kind, death })));
  }
  const { failed } = await sweep("late resume and death", all, (c) => `${kinds[c.kind]!.name}, dead at ${step(c.death)}`, async ({ kind, death }) => {
    const { rig } = await run(kinds[kind]!, death);
    // However often, and whatever the originals look like by then: the resume may still arrive, and would undo a pause that somebody else asked for.
    for (const time of ["first", "second"]) {
      const [result] = (await rig.bounded(rig.coordinator({ alive, limits }).recover(), "recover")) ?? [];
      rig.want("outcome", result?.outcome === "attention" && journals(rig.state)[0]?.outcome === "attention", `the ${time} recovery says ${result?.outcome}`);
      rig.want("doubt", (result?.doubts?.length ?? 0) > 0 && (result?.errors.length ?? 1) === 0, `the ${time} recovery: ${JSON.stringify(result)}`);
      // One that does not run is said to: its claim was given up on disk for a resume that no answer is known of, and it is not resumed a second time.
      for (const [id, name] of rig.cluster.originals) rig.want("originals", rig.cluster.machinesById.get(id)!.phase === "running" || result?.doubts?.some((d) => NOT_RESUMED.test(d) && d.startsWith(`original ${name} `)) === true, `${name} does not run after the ${time} recovery, which does not say so`);
    }
    await rig.noted({ alive, limits }, true);
    rig.want("outcome", journals(rig.state)[0]?.outcome === "rolled-back" && journals(rig.state)[0]?.acknowledged !== undefined, `${journals(rig.state)[0]?.outcome} after it was acknowledged`);
    return rig.check();
  });
  assert.equal(failed.length, 0, report(failed));
});

test("sweep: a write fails while another process takes over; the originals run, or are said to be paused, and none is resumed", async () => {
  const states = ["arming", "paused", "captured", "resuming", "creating"];
  /** A fork whose process died on entering the state, and its recovery while storage is broken. */
  const run = async (at: string, broken?: Broken) => {
    const rig = await Rig.group(make), death = new Death(rig.state, {});
    void rig.coordinator({ cloud: death.wrap(rig.cluster), onJournal: (j) => {
      if (j.state === at) (death as unknown as { die(): void }).die();
      return death.onJournal(j);
    } }).fork({ group: "shop", name: "one" });
    rig.state = await death.dead;
    const storage = breaking(rig.state, broken);
    const [result] = await rig.coordinator({ alive }).recover().catch(() => []);
    storage.heal();
    return { rig, result, writes: storage.seen.journal };
  };
  const all: { at: string; n: number; when: Broken["when"]; on: boolean }[] = [];
  for (const at of states) {
    const { writes } = await run(at);
    for (let n = 1; n <= writes; n += 1) for (const when of ["before", "after"] as const) for (const on of [false, true]) all.push({ at, n, when, on });
  }
  const { failed } = await sweep("takeover storage", all, (c) => `died at ${c.at}, recovery's write ${c.n} fails ${c.when}${c.on ? ", and all after it" : ""}`, async ({ at, n, when, on }) => {
    const { rig, result } = await run(at, { what: "journal", when, hits: (m) => (on ? m >= n : m === n) });
    for (const [id, name] of rig.cluster.originals) {
      const original = rig.cluster.machinesById.get(id)!;
      if (original.phase === "running") {
        rig.want("originals", !original.agent.current()?.gate, `${name} holds a gate after a recovery that said ${result?.outcome}`);
        continue;
      }
      // Left paused, and said to be: the run that paused it is dead, and whatever the journal says of the pause, this one did not ask for it.
      const said = result?.outcome === "attention" && ["paused", "captured", "resuming"].includes(at) && result.doubts?.some((d) => NOT_RESUMED.test(d) && d.startsWith(`original ${name} `));
      rig.want("originals", said === true, `${name} is ${original.phase} after a recovery that said ${JSON.stringify(result)}`);
    }
    return settled(rig, { alive });
  });
  assert.equal(failed.length, 0, report(failed));
});

test("sweep: a fork dies while an older one is up, and both are taken care of at once", async () => {
  const start = async (death?: Step) => {
    const rig = await Rig.group(make);
    await rig.fork("older", "complete");
    const from = rig.cluster.log.length, dying = new Death(rig.state, death ?? {});
    let writes = 0;
    const forking = rig.coordinator({ cloud: dying.wrap(rig.cluster), onJournal: (j) => { writes += 1; return dying.onJournal(j); } }).fork({ group: "shop", name: "one" });
    const state = await Promise.race([dying.dead, forking.then(() => undefined, () => undefined)]);
    if (state) rig.state = state;
    return { rig, to: [writes, rig.cluster.log.length - from] as [number, number] };
  };
  const all = steps([0, 0], (await start()).to).flatMap((death) => [0, 15].map((ms) => ({ death, ms })));
  const { failed } = await sweep("beside another", all, (c) => `dead at ${step(c.death)}, the removal ${c.ms} ms before the recovery`, async ({ death, ms }) => {
    const { rig } = await start(death), { cluster } = rig;
    const removing = rig.coordinator({ alive }).remove("older").then((r) => r.outcome, (e: Error) => e.name);
    await sleep(ms);
    const recovered = (await rig.bounded(rig.coordinator({ alive }).recover(), "recover")) ?? [];
    const removed = await removing;
    // Nothing may be wrong after the recovery. It is no fault of it that nobody knows what the dead process's last requests
    // are, nor that something has the marks of one of them: that is reported, and is the operator's to settle.
    rig.want("answers", ["removed", "UsageError"].includes(removed) && recovered.every((r) => r.errors.every((e) => NOT_ADOPTED.test(e))), `${removed}; ${recovered.flatMap((r) => r.errors).join()}`);
    // An original is left paused if the process died between its pause and its resume: the recovery says so, and leaves it to the operator. Every other one
    // runs, with its gate open.
    const left = new Set(recovered.flatMap((r) => r.doubts ?? []).filter((d) => NOT_RESUMED.test(d)).map((d) => d.split(" ")[1]!));
    const dead = journals(rig.state).find((j) => j.fork === "one");
    rig.want("left", left.size === 0 || ["pausing", "paused", "capturing", "captured", "resuming"].includes(dead?.state ?? ""), `${[...left].join()} left paused by a recovery from ${dead?.state}, with ${dead?.paused?.join()} on record`);
    for (const [id, name] of cluster.originals) {
      const original = cluster.machinesById.get(id)!;
      rig.want("originals", left.has(name) ? original.phase === "paused" : original.phase === "running" && !original.agent.current()?.gate, `${name} is ${original.phase}${left.has(name) ? ", and is said to be paused" : ""}`);
    }
    return settled(rig, { alive });
  });
  assert.equal(failed.length, 0, report(failed));
});
