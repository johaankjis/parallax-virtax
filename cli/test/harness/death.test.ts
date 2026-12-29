// The coordinator dies at every journal write and every request; another one recovers, and dies too.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Setup } from "../../src/types.ts";
import { journals } from "../fake/check.ts";
import { MUTATING } from "../fake/cluster.ts";
import { DEAD_PID, Death } from "../fake/faults.ts";
import * as scenario from "../fake/scenarios.ts";
import { load, once, report, Rig, show, sweep } from "../fake/support.ts";

const make = await load();
const alive: NonNullable<Setup["alive"]> = (owner) => owner.pid !== DEAD_PID;
type Point = { journal?: number; request?: number; sent?: boolean };
type Work = "fork" | "remove";

const label = (p: Point) => (p.journal ? `journal write ${p.journal}` : `request ${p.request} ${p.sent ? "sent" : "not sent"}`);
const points = (writes: number, requests: number): Point[] => [
  ...Array.from({ length: writes }, (_, n) => ({ journal: n + 1 })),
  ...Array.from({ length: requests }, (_, n) => [{ request: n + 1, sent: false }, { request: n + 1, sent: true }]).flat(),
];

/** A rig whose coordinator died at the point, during a fork or a removal. */
async function dead(point: Point, work: Work = "fork"): Promise<Rig> {
  const rig = await Rig.group(make);
  if (work === "remove") await rig.fork("one", "complete");
  const death = new Death(rig.state, point);
  const coordinator = rig.coordinator({ cloud: death.wrap(rig.cluster), onJournal: death.onJournal });
  const running: Promise<unknown> = work === "fork" ? coordinator.fork({ group: "shop", name: "one" }) : coordinator.remove("one");
  const state = await Promise.race([death.dead, running.then(() => undefined, () => undefined)]);
  // With fewer polls than the recorded run, the point may not be reached.
  if (state) rig.state = state;
  // Not quiesced: what was sent last may still be under way when the next process begins.
  return rig;
}

/** Recovers, then recovers again, which must change nothing. */
async function recover(rig: Rig): Promise<void> {
  const first = await rig.bounded(rig.coordinator({ alive }).recover(), "recover");
  await rig.cluster.quiesce();
  const before = rig.cluster.log.length;
  const again = await rig.bounded(rig.coordinator({ alive }).recover(), "recover twice");
  const changed = rig.cluster.log.slice(before).filter((r) => MUTATING.has(r.method) && !r.no); // a clear no changed nothing: a disk of a machine that is left alone
  rig.want("recover-twice", changed.length === 0 && (again ?? []).every((r) => r.actions.length === 0),
    `the first answered ${JSON.stringify((first ?? []).map((r) => [r.outcome, r.actions.length, r.errors, r.doubts]))}; the second did ${[...changed.map((r) => r.method), ...(again ?? []).flatMap((r) => r.actions)].join()}`);
}

/**
 * What a death leaves is recovered, twice, and then, where nothing is wrong but that nobody knows what the dead process asked for last, taken note of. A
 * removal cut short is taken up again by `recover`, or else by another `remove`: it sends nothing that could arrive late and matter, so it leaves no doubt.
 */
async function finish(rig: Rig, work: Work): Promise<void> {
  await recover(rig);
  const acknowledged = await rig.noted({ alive }, true);
  if (work !== "remove") return;
  rig.want("doubt-unwarranted", acknowledged.length === 0, `a removal that was cut short had to be acknowledged: ${acknowledged.join("; ")}`);
  if (journals(rig.state)[0]?.outcome !== "removed") await rig.bounded(rig.coordinator({ alive }).remove("one"), "remove again");
  rig.want("outcome", journals(rig.state)[0]?.outcome === "removed", `${journals(rig.state)[0]?.outcome} after removing again`);
}

/** How many journal writes and requests an undisturbed run makes. */
async function measure(rig: Rig, run: (extra: Partial<Setup>) => Promise<unknown>): Promise<[number, number]> {
  let writes = 0;
  const from = rig.cluster.log.length;
  await run({ onJournal: () => { writes++; } });
  return [writes, rig.cluster.log.length - from];
}

for (const work of ["fork", "remove"] as const) {
  test(`sweep: death at every journal write and request of a ${work}`, async (t) => {
    const rig = await Rig.group(make);
    if (work === "remove") await rig.fork("one", "complete");
    const all = points(...await measure(rig, (extra) => (work === "fork" ? rig.coordinator(extra).fork({ group: "shop", name: "one" }) : rig.coordinator(extra).remove("one"))));
    const { total, ran, failed } = await sweep(`death ${work}`, all, label, async (point) => {
      const rig = await dead(point, work);
      await finish(rig, work);
      return rig.check();
    });
    t.diagnostic(`${ran} of ${total} deaths`);
    assert.equal(failed.length, 0, report(failed));
  });
}

test("sweep: recovery dies at each of its steps and is run again", async (t) => {
  // Deaths that leave the most to do: asked for a network; originals paused; forks made; a removal half done.
  const probe = await Rig.group(make);
  const seen: { write: number; request: number; method: string }[] = [];
  let writes = 0;
  const from = probe.cluster.log.length;
  await probe.fork("one", "complete", { onJournal: () => { writes++; } });
  probe.cluster.log.slice(from).forEach((r, n) => seen.push({ write: writes, request: n + 1, method: r.method }));
  const request = (method: string, last = false) => (last ? seen.findLast((s) => s.method === method) : seen.find((s) => s.method === method))!.request;
  const firsts: [Point, Work][] = [
    [{ request: request("createNetwork"), sent: true }, "fork"],
    [{ request: request("pointReady"), sent: false }, "fork"],
    [{ request: request("createFork", true), sent: true }, "fork"],
    [{ request: 3, sent: true }, "remove"],
  ];
  const all: { first: Point; work: Work; second: Point }[] = [];
  for (const [first, work] of firsts) {
    const rig = await dead(first, work);
    const steps = await measure(rig, (extra) => rig.coordinator({ ...extra, alive }).recover());
    all.push(...points(...steps).map((second) => ({ first, work, second })));
  }
  const { total, ran, failed } = await sweep("death recovery", all, (c) => `${c.work} died at ${label(c.first)}, recovery at ${label(c.second)}`, async ({ first, work, second }) => {
    const rig = await dead(first, work);
    const death = new Death(rig.state, second);
    const recovering = rig.coordinator({ cloud: death.wrap(rig.cluster), onJournal: death.onJournal, alive }).recover();
    const state = await Promise.race([death.dead, recovering.then(() => undefined, () => undefined)]);
    if (state) rig.state = state;
    await finish(rig, work);
    return rig.check();
  });
  t.diagnostic(`${ran} of ${total} second deaths`);
  assert.equal(failed.length, 0, report(failed));
});

test("two recoveries at once", async () => {
  const { failed } = await sweep("two recoveries", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], (n) => `death at journal write ${3 * n}`, async (n) => {
    const rig = await dead({ journal: 3 * n });
    await rig.bounded(Promise.all([rig.coordinator({ alive }).recover(), rig.coordinator({ alive }).recover()]), "two recoveries");
    await rig.rest({ alive }, true);
    return rig.check();
  });
  assert.equal(failed.length, 0, report(failed));
});

test("a live owner is left alone", once, async () => {
  assert.equal(show(await scenario.liveOwner(make)), "");
});

test("an owner that is another process is dead; one that lives, by the real process table, is not", once, async () => {
  // The default `alive`: a made-up process is gone.
  const rig = await dead({ journal: 8 });
  await rig.bounded(rig.coordinator().recover(), "recover by the process table");
  await rig.rest({}, true);
  assert.deepEqual(await rig.check(), []);
});
