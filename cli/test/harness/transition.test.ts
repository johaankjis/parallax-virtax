// A pause that the cluster has taken comes about a little later, and until then a resume is refused. The way back must not spend its one resume on that.
import assert from "node:assert/strict";
import { test } from "node:test";
import { journals } from "../fake/check.ts";
import { at, fault } from "../fake/faults.ts";
import { leftPaused, load, once, Rig, show, SMALL } from "../fake/support.ts";

const make = await load();
const limits = { ...SMALL, settle: 15 };
const NAMES = ["alpha", "bravo", "carol", "delta"];
const phase = (rig: Rig, name: string) => rig.cluster.machinesById.get(rig.world.ids[name]!)!.phase;
/** Every resume that was asked of this original: whether it was taken, and how the original was when it arrived. */
const resumes = (rig: Rig, name: string) => rig.cluster.log.filter((r) => r.method === "resume" && r.target === rig.world.ids[name]).map((r) => `${r.ok ? "taken" : r.no ? "refused" : "unanswered"} while ${r.originals[name]}`);

for (const exclusive of [false, true]) test(`a fork that is cancelled while its pauses are still coming about waits for them, and resumes every original with one request${exclusive ? " (exclusive)" : ""}`, once, async () => {
  const rig = await Rig.group(make), cancel = new AbortController();
  rig.cluster.timing.pauseMs = 100;
  const result = await rig.fork("one", "rolled-back", { limits, ...(exclusive ? { exclusive } : {}), onJournal: (j) => {
    if (j.state === "pausing" && j.paused?.length === 4) cancel.abort();
  } }, cancel.signal);
  assert.ok(cancel.signal.aborted, "it was cancelled right after the four answers");
  assert.deepEqual([result?.outcome, result?.cancelled, result?.doubts, result?.left], ["rolled-back", true, undefined, []]);
  for (const name of NAMES) assert.deepEqual([phase(rig, name), resumes(rig, name)], ["running", ["taken while paused"]], name);
  assert.deepEqual([journals(rig.state)[0]!.pauseAsked, journals(rig.state)[0]!.paused], [false, []]);
  assert.equal(show(await rig.check()), "");
});

test("a failure beside pauses that are still coming about does not spend their resumes either", once, async () => {
  const rig = await Rig.group(make);
  rig.cluster.timing.pauseMs = 100;
  rig.cluster.faults = [fault("refused", at("pause", "delta"))];
  const result = await rig.fork("one", "rolled-back", { limits });
  assert.deepEqual([result?.outcome, result?.doubts], ["rolled-back", undefined]);
  for (const name of NAMES.slice(0, 3)) assert.deepEqual([phase(rig, name), resumes(rig, name)], ["running", ["taken while paused"]], name);
  assert.deepEqual([phase(rig, "delta"), resumes(rig, "delta")], ["running", []]);
  assert.equal(show(await rig.check()), "");
});

test("a pause that does not come about while the way back can wait is asked to end once, at the last moment; if that is refused the original is reported, not asked again", once, async () => {
  const rig = await Rig.group(make), id = rig.world.ids["alpha"]!;
  rig.cluster.timing.pauseMs = 1_500;
  const result = await rig.fork("one", "attention", { limits: { ...limits, request: 200, recovery: 700 } });
  for (const name of NAMES) assert.deepEqual(resumes(rig, name), ["refused while running"], name);
  assert.deepEqual(result?.doubts, NAMES.map((name) => leftPaused(name, rig.world.ids[name]!, "running, wanted paused")));
  await rig.cluster.quiesce();
  assert.ok(NAMES.every((name) => phase(rig, name) === "paused"), "the pauses came about after the way back had ended");
  // Whoever comes later has no claim: it says so, and leaves them; on the operator's word they are resumed.
  const [later] = await rig.coordinator({ limits }).recover();
  assert.deepEqual([later?.outcome, later?.doubts?.includes(leftPaused("alpha", id)), resumes(rig, "alpha").length], ["attention", true, 1]);
  const [worded] = await rig.coordinator({ limits, exclusive: true }).recover();
  assert.deepEqual(worded?.actions.filter((a) => a.startsWith("resumed")).sort(), NAMES.map((name) => `resumed ${name}`));
  assert.ok(NAMES.every((name) => phase(rig, name) === "running"));
  await rig.noted({ limits }, true); // the later runs had the journal alone
  assert.equal(show(await rig.check()), "");
});
