// The control plane is lost for longer than recovery may take.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { journals } from "../fake/check.ts";
import { at, fault } from "../fake/faults.ts";
import { load, NOT_RESUMED, once, Rig, show } from "../fake/support.ts";

const make = await load();
const LIMITS = { recovery: 700 } as never;
const LOST = 3000;

for (const [when, method, member, paused] of [["while the originals are paused", "capture", "carol", true], ["while the forks are made", "createFork", "bravo", false]] as const) {
  test(`lost ${when}: attention, told honestly; recover puts right what it may, and the lost requests are for the operator to note`, once, async () => {
    const rig = await Rig.group(make);
    rig.cluster.faults = [fault("outage", at(method, member), LOST)];
    const began = performance.now();
    const result = await rig.fork("one", "attention", { limits: LIMITS });
    assert.ok(result);
    const phases = () => [...rig.cluster.originals.keys()].map((id) => rig.cluster.machinesById.get(id)!.phase);
    assert.deepEqual(phases(), phases().map(() => (paused ? "paused" : "running")));
    assert.ok(result.errors.length > 0);
    assert.equal(journals(rig.state)[0]?.outcome, "attention");
    assert.equal(show(rig.violations), "");
    assert.ok(result.left.length > 0, "something is left and said to be");

    await sleep(Math.max(0, began + LOST + 100 - performance.now()));
    const recovered = await rig.bounded(rig.coordinator().recover(), "recover");
    assert.equal(recovered?.[0]?.before, "attention");
    // What was made is gone. The originals run, or are reported as paused: the run that paused them is over, and this one did not ask for it.
    assert.deepEqual(phases(), phases().map(() => (paused ? "paused" : "running")));
    assert.equal((recovered?.[0]?.doubts ?? []).filter((d) => NOT_RESUMED.test(d)).length, paused ? 4 : 0);
    assert.deepEqual(recovered?.[0]?.errors, []);
    assert.deepEqual(rig.cluster.items(`parallax-${result.operation}`).filter((i) => !rig.world.untouched.has(i.id)), []);
    // But the requests that were lost had no answer, and no later look can say that they will not arrive: recovery does not end the operation, however often.
    assert.equal(recovered?.[0]?.outcome, "attention");
    assert.ok((recovered?.[0]?.doubts ?? []).some((d) => d.includes(`the making of ${method === "capture" ? "point" : "machine"}-${member}`)), JSON.stringify(recovered?.[0]?.doubts));
    assert.equal((recovered?.[0]?.doubts ?? []).some((d) => d.includes("a pause or a resume")), paused, "the originals' claim is open exactly if they were paused");
    const again = await rig.bounded(rig.coordinator().recover(), "recover again");
    assert.equal(again?.[0]?.outcome, "attention");
    assert.deepEqual(again?.[0]?.actions, []);
    await assert.rejects(rig.coordinator().fork({ group: "shop", name: "two" }), /was not finished/);
    // The operator's word resumes them, and ends it.
    if (paused) await rig.bounded(rig.coordinator({ exclusive: true }).recover(), "recover on the operator's word");
    assert.deepEqual(phases(), phases().map(() => "running"));
    const noted = await rig.bounded(rig.coordinator().acknowledge("one"), "acknowledge");
    assert.equal(noted?.outcome, "rolled-back", JSON.stringify(noted));
    assert.equal(show(await rig.check()), "");
    assert.equal((await rig.fork("two", "complete"))?.outcome, "complete");
  });
}

test("recover while it is still lost ends in attention again and harms nothing; nothing is acknowledged while something is wrong", once, async () => {
  const rig = await Rig.group(make);
  rig.cluster.faults = [fault("outage", at("capture", "alpha"), 600_000)];
  await rig.fork("one", "attention", { limits: LIMITS });
  const still = await rig.bounded(rig.coordinator({ limits: LIMITS }).recover(), "recover during the outage");
  assert.equal(still?.[0]?.outcome, "attention");
  assert.ok((still?.[0]?.errors.length ?? 0) > 0, "what could not be put right is an error, not a doubt");
  // The originals are still paused: that is not a thing to take note of, but one to put right.
  const refused = await rig.bounded(rig.coordinator({ limits: LIMITS }).acknowledge("one"), "acknowledge during the outage");
  assert.equal(refused?.outcome, "attention");
  assert.ok((refused?.errors.length ?? 0) > 0 && (refused?.doubts?.length ?? 0) > 0, JSON.stringify(refused));
  assert.equal(journals(rig.state)[0]?.acknowledged, undefined);
  assert.equal(journals(rig.state)[0]?.pauseAsked, true);
  (rig.cluster as unknown as { outageUntil: number }).outageUntil = 0; // it is back
  await rig.rest();
  assert.equal(show(await rig.check()), "");
});
