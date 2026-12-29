// What the guest agents may report, and what the coordinator must make of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as scenario from "../fake/scenarios.ts";
import { load, once, Rig, show } from "../fake/support.ts";

const make = await load();
const cases = {
  "an opening connection once: one re-arm with a new generation": scenario.opening(1),
  "an opening connection up to the budget": scenario.opening(2),
  "an opening connection beyond the budget": scenario.opening(99),
  "SYN_RECV is opening too": scenario.opening(1, "SYN_RECV"),
  "FIN_WAIT1 is not a reason to re-arm, and not a failure when both ends agree": scenario.opening(99, "FIN_WAIT1"),
  "a connection listed by one end only, with nothing opening": scenario.oneSided(),
  "a connection listed by one end only, with one closing": scenario.oneSided("FIN_WAIT1"),
  "a watchdog that expired during the capture": scenario.expiredDuringCapture,
  "an agent that failed in one fork": scenario.badFork({ activationFails: true }),
  "a sequence that stands still": scenario.stuckSequence,
  "a fork with the wrong address": scenario.badFork({ wrongAddress: "10.1.0.200" }),
  "a fork whose restore hook never came": scenario.badFork({ noRestoreHook: true }),
  "an original busy with another generation": scenario.foreignGeneration,
};
for (const [name, run] of Object.entries(cases)) test(name, once, async () => assert.equal(show(await run(make)), ""));

test("a re-arm comes after every original was released and read as running", once, async () => {
  const rig = await Rig.group(make);
  rig.cluster.agents = { delta: { opening: (arm) => (arm === 1 ? { SYN_SENT: 1 } : {}) } };
  const result = await rig.fork("one", "complete");
  const log = rig.cluster.log;
  const arms = log.filter((r) => r.method === "agent.Arm");
  const second = arms.find((r) => (r.args as { generation: string }).generation !== (arms[0]!.args as { generation: string }).generation)!;
  for (const id of rig.cluster.originals.keys()) {
    const before = log.filter((r) => r.target === id && r.ok && r.end! < second.start);
    assert.ok(before.some((r) => r.method === "agent.Release"), "released first");
    assert.ok(before.findLast((r) => r.method === "machine" || r.method === "agent.Release")?.method === "machine", "and then read as running");
  }
  assert.equal(result?.rearms[0]?.reason, "connection-opening");
  assert.equal(show(await rig.check()), "");
});

test("a watchdog that runs out by guest time, not while the machine is paused", once, async () => {
  // A second of the watchdog lasts 40 ms here; the machines are paused for longer than the whole of it.
  const rig = await Rig.group(make, { behaviour: { secondMs: 40 } });
  rig.cluster.timing.pointMs = 1500;
  const result = await rig.bounded(rig.coordinator({ limits: { watchdog: 30 } as never }).fork({ group: "shop", name: "one" }), "fork");
  assert.equal(result?.outcome, "complete", result?.errors.join("; "));
  assert.equal(show(await rig.check()), "");
});

test("a release asked while the worker starts may end it without a status", once, async () => {
  const rig = await Rig.group(make, { behaviour: { cancelAtStartup: true, armMs: 60 } });
  const cancel = new AbortController();
  rig.cluster.onEnd.push((r) => { if (r.method === "agent.Arm" && r.member === "delta") cancel.abort(); });
  const result = await rig.fork("one", "rolled-back", {}, cancel.signal);
  assert.equal(result?.cancelled, true);
  assert.equal(show(await rig.check()), "");
});
