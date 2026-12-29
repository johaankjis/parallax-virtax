// Cancellation before and after every request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { at, places, where } from "../fake/faults.ts";
import { load, once, report, Rig, sweep } from "../fake/support.ts";

const make = await load();

test("sweep: cancel before and after every request of a fork", async (t) => {
  const recorded = await Rig.group(make);
  const from = recorded.cluster.log.length;
  await recorded.fork("one", "complete");
  const requests = places(recorded.cluster.log.slice(from));
  const all = requests.flatMap((place) => (["before", "after"] as const).map((when) => ({ place, when })));
  const { total, ran, failed } = await sweep("cancel", all, (c) => `cancel ${c.when} ${where(c.place)}`, async ({ place, when }) => {
    const rig = await Rig.group(make);
    const cancel = new AbortController();
    const met = at(place.method, place.member, place.nth);
    let chosen: unknown;
    let complete = false;
    rig.cluster.onStart.push((r) => { if (met(r)) { chosen = r; if (when === "before") cancel.abort(); } });
    rig.cluster.onEnd.push((r) => { if (r === chosen && when === "after") cancel.abort(); });
    const result = await rig.fork("one", undefined, { onJournal: (j) => { complete ||= j.state === "complete" && !cancel.signal.aborted; } }, cancel.signal);
    if (result && cancel.signal.aborted && !complete) {
      // Once complete is written, cancel has no effect; before that it must end the way forward.
      rig.want("cancel", result.outcome === "rolled-back" && result.cancelled, `${result.outcome}, cancelled ${result.cancelled}`);
    } else if (result) rig.want("cancel", result.outcome === "complete" && !result.cancelled, `${result.outcome} without a cancel in time`);
    return rig.check();
  });
  t.diagnostic(`${ran} of ${total} cases`);
  assert.equal(failed.length, 0, report(failed));
});

test("cancel while the caller's check runs, and after the fork is complete", once, async () => {
  const rig = await Rig.group(make);
  const cancel = new AbortController();
  const result = await rig.bounded(rig.coordinator().fork({
    group: "shop", name: "one",
    check: (_fork, call) => new Promise((_, reject) => { call.signal.addEventListener("abort", () => reject(new Error("aborted"))); cancel.abort(); }),
  }, cancel.signal), "fork");
  assert.equal(result?.outcome, "rolled-back");
  assert.equal(result.cancelled, true);
  const late = new AbortController();
  const second = await rig.bounded(rig.coordinator().fork({ group: "shop", name: "two" }, late.signal), "fork");
  late.abort();
  assert.equal(second?.outcome, "complete");
  assert.deepEqual(await rig.check(), []);
});
