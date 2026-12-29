// A resume that the cluster clearly refuses did nothing, so the claim to the pause is had again: for ONE further resume, which the journal names before it is
// sent, and only if a read begun after the no still shows the pause. Nothing is asked again after a resume that has no answer, by a time limit, a lost
// connection or anything else that is not a clear no; nor, without the caller's word, after one that could not be written down first. With the caller's word
// that nobody else pauses these machines (`exclusive`) everything is as it was.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Event, MachineView } from "../../src/types.ts";
import { journals } from "../fake/check.ts";
import type { Request } from "../fake/cluster.ts";
import { at, fault } from "../fake/faults.ts";
import type { FaultKind } from "../fake/faults.ts";
import { breaking } from "../fake/storage.ts";
import { leftPaused, load, once, Rig, show, SMALL } from "../fake/support.ts";

const make = await load();
const limits = { ...SMALL, settle: 15 };
const NAMES = ["alpha", "bravo", "carol", "delta"];
const UNRECORDED = "a pause or a resume of the originals: the process that asked for them did not record that every one had its answer";
const phase = (rig: Rig, name: string) => rig.cluster.machinesById.get(rig.world.ids[name]!)!.phase;
const journal = (rig: Rig) => journals(rig.state)[0]!;
const asked = (rig: Rig, name: string) => rig.cluster.log.filter((r) => r.method === "resume" && r.target === rig.world.ids[name]);
/** Every resume that was asked of this original: what became of it, and how the original was when it was asked. */
const resumes = (rig: Rig, name: string) => asked(rig, name).map((r) => `${r.ok ? "taken" : r.no ? `refused (${r.code})` : "unanswered"} while ${r.originals[name]}`);
const resumeOf = (name: string) => (r: Request) => r.method === "resume" && r.member === name;
const events = (rig: Rig) => readFileSync(join(rig.state, "evidence", journal(rig).id, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Event);
/** What an operator does about originals that a run reported and left: looks, gives the word, and takes note. Then nothing is left. */
async function byTheOperator(rig: Rig, name: string, requests: number): Promise<void> {
  const id = rig.world.ids[name]!;
  // A later run has the journal alone, and no claim: it says that the original is paused, and asks for nothing.
  const [later] = await rig.coordinator({ limits }).recover();
  assert.deepEqual([later?.outcome, later?.errors, later?.doubts?.includes(leftPaused(name, id)), asked(rig, name).length, phase(rig, name)], ["attention", [], true, requests, "paused"]);
  const [worded] = await rig.coordinator({ limits, exclusive: true }).recover();
  assert.ok(worded?.actions.includes(`resumed ${name}`));
  assert.deepEqual([phase(rig, name), asked(rig, name).length, asked(rig, name).at(-1)!.exclusive], ["running", requests + 1, true]);
  await rig.noted({ limits }, true); // the later runs had the journal alone
  assert.equal(show(await rig.check()), "");
}

// ------------------------------------------------------------ the one further resume

for (const way of ["forward", "back"] as const) test(`a resume that the cluster clearly refuses is asked once more, on the way ${way}: after a read that still shows the pause, and named in the journal before it is sent`, once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, id = rig.world.ids["alpha"]!;
  cluster.faults = [...(way === "back" ? [fault("refused", at("capture", "bravo"))] : []), fault("refused", resumeOf("alpha"))];
  // What is on disk at the moment each resume of alpha is asked.
  const onDisk: { claimed: boolean; retried: string[] | undefined }[] = [];
  cluster.onStart.push((r) => { if (resumeOf("alpha")(r)) onDisk.push({ claimed: journal(rig).paused!.includes("alpha"), retried: journal(rig).retried }); });
  const result = await rig.fork("one", "rolled-back", { limits });
  assert.deepEqual([result?.outcome, result?.doubts, result?.left], ["rolled-back", undefined, []]);
  assert.deepEqual(resumes(rig, "alpha"), ["refused (injected) while paused", "taken while paused"]);
  assert.deepEqual(onDisk, [{ claimed: false, retried: undefined }, { claimed: false, retried: ["alpha"] }]);
  for (const name of NAMES.slice(1)) assert.deepEqual([phase(rig, name), resumes(rig, name)], ["running", ["taken while paused"]], name);
  // Between the two the original was read again, by a read begun after the no, and it was still paused.
  const [first, second] = asked(rig, "alpha");
  assert.ok(cluster.log.some((r) => r.method === "machine" && r.target === id && r.ok && r.start > first!.end! && r.end! < second!.start && (r.answer as MachineView).wanted === "paused"));
  // The records say what happened: the no, that one more was asked because of it, and the answer to that.
  const told = events(rig).filter((e) => e.member === "alpha" && (e.what === "resume" || e.what === "resume once more"));
  assert.deepEqual(told.map((e) => `${e.type} ${e.what}${e.outcome ? ` ${e.outcome}` : ""}`), ["call resume refused", "note resume once more", "call resume ok"]);
  assert.match(told[1]!.detail!, /^after the cluster's clear no: injected: /);
  assert.deepEqual([journal(rig).outcome, journal(rig).pauseAsked, journal(rig).paused, journal(rig).retried], ["rolled-back", false, [], ["alpha"]]);
  assert.equal(show(await rig.check()), "");
});

test("a second clear no ends it: no third request is sent; the original stays paused and is an error of the fork, and every later run reports it and leaves it", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig;
  cluster.faults = [fault("refused", at("capture", "bravo")), fault("refused", resumeOf("alpha")), fault("refused", resumeOf("alpha"))];
  const began = performance.now(), result = await rig.fork("one", "attention", { limits });
  assert.ok(performance.now() - began < limits.recovery, "the way back had three seconds, and did not use them to ask again");
  assert.deepEqual(resumes(rig, "alpha"), ["refused (injected) while paused", "refused (injected) while paused"]);
  assert.match(result!.errors.join("\n"), /^original alpha \(\S+\): it is paused after its resume was clearly refused twice \(injected: .*; then injected: .*\): it is not resumed, and this run does not ask again$/m);
  assert.deepEqual([result?.doubts, phase(rig, "alpha")], [undefined, "paused"]);
  for (const name of NAMES.slice(1)) assert.deepEqual([phase(rig, name), resumes(rig, name)], ["running", ["taken while paused"]], name);
  assert.deepEqual([journal(rig).outcome, journal(rig).pauseAsked, journal(rig).paused, journal(rig).retried], ["attention", true, [], ["alpha"]]);
  assert.equal(show(await rig.check({ attention: true })), "");
  await byTheOperator(rig, "alpha", 2);
});

test("the no that says the machine is not paused gives no further resume: the pause that the claim was about is not what is there", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, id = rig.world.ids["alpha"]!;
  // Somebody else resumes alpha as our resume is on its way, and pauses it again right after our resume was refused.
  cluster.faults = [fault("refused", at("capture", "bravo"))];
  let theirs = 0;
  cluster.onStart.push((r) => { if (resumeOf("alpha")(r) && theirs++ === 0) cluster.byAnother("resume", id); });
  cluster.onEnd.push((r) => { if (resumeOf("alpha")(r) && theirs === 1) cluster.byAnother("pause", id); });
  const result = await rig.fork("one", "attention", { limits });
  assert.deepEqual(asked(rig, "alpha").map((r) => [r.no, r.code]), [[true, "wrong-phase"]]);
  assert.deepEqual([result?.doubts, phase(rig, "alpha"), journal(rig).retried], [[leftPaused("alpha", id)], "paused", undefined]);
  assert.equal(show(await rig.check({ attention: true })), "");
  await byTheOperator(rig, "alpha", 1);
});

// ------------------------------------------------------------ the pause authority

test("after the no, a read that shows the original meant to run ends the claim: nothing more is asked", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, id = rig.world.ids["alpha"]!;
  cluster.faults = [fault("refused", at("capture", "bravo")), fault("refused", resumeOf("alpha"))];
  // Somebody else resumes alpha right after our resume was refused.
  cluster.onEnd.push((r) => { if (resumeOf("alpha")(r) && r.no) cluster.byAnother("resume", id); });
  const result = await rig.fork("one", "rolled-back", { limits });
  assert.deepEqual([result?.outcome, result?.doubts], ["rolled-back", undefined]);
  assert.deepEqual([resumes(rig, "alpha"), phase(rig, "alpha"), journal(rig).retried], [["refused (injected) while paused"], "running", undefined]);
  assert.equal(show(await rig.check()), "");
});

test("nor if it is paused again after that read: that pause is somebody else's, and is reported and left", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, id = rig.world.ids["alpha"]!, short = { ...limits, request: 150, recovery: 900 };
  // Delta's pause has no answer, so the way back looks at the originals a second time. Alpha's resume is clearly refused; then somebody else resumes alpha,
  // which is read, and pauses it again.
  cluster.faults = [fault("never", at("pause", "delta")), fault("refused", resumeOf("alpha"))];
  let refused = false, seen = false;
  cluster.onEnd.push((r) => {
    if (resumeOf("alpha")(r) && r.no && !refused) {
      refused = true;
      cluster.byAnother("resume", id);
    } else if (refused && !seen && r.method === "machine" && r.target === id && r.ok && (r.answer as MachineView).wanted === "running") {
      seen = true;
      cluster.byAnother("pause", id);
    }
  });
  const result = await rig.fork("one", "attention", { limits: short });
  assert.ok(refused && seen, "it was refused, read as meant to run, and paused again after that");
  assert.deepEqual([resumes(rig, "alpha"), phase(rig, "alpha"), journal(rig).retried], [["refused (injected) while paused"], "paused", undefined]);
  assert.deepEqual(result?.doubts, ["the pause of delta: no answer", leftPaused("alpha", id)]);
  cluster.byAnother("resume", id); // its other user ends its own pause
  await rig.rest({ limits: short });
  assert.equal(show(await rig.check()), "");
});

// ------------------------------------------------------------ no answer

const AMBIGUOUS: readonly [kind: FaultKind, ms: number, what: string, arrives: boolean][] = [
  ["never", 0, "the time limit passed", false], ["lost-before", 0, "the connection was lost before it arrived", false],
  ["lost-after", 0, "it arrived, and its answer was lost", true], ["late", 40, "it arrived after its caller had given up", true],
];
for (const [kind, ms, what, arrives] of AMBIGUOUS) test(`a resume without an answer is not asked again: ${what}`, once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, id = rig.world.ids["alpha"]!, short = { ...limits, request: 150 };
  cluster.faults = [fault("refused", at("capture", "bravo")), fault(kind, resumeOf("alpha"), ms)];
  const result = await rig.fork("one", "attention", { limits: short });
  assert.deepEqual(resumes(rig, "alpha"), ["unanswered while paused"]);
  assert.ok(result!.doubts!.includes("the resume of alpha: no answer"));
  assert.equal(journal(rig).retried, undefined);
  await cluster.quiesce();
  assert.equal(phase(rig, "alpha"), arrives ? "running" : "paused");
  if (!arrives) assert.ok(result!.doubts!.includes(leftPaused("alpha", id)));
  // Nor by a later run, which has no claim at all.
  const [later] = await rig.coordinator({ limits: short }).recover();
  assert.deepEqual([later?.outcome, asked(rig, "alpha").length], ["attention", 1]);
  await rig.rest({ limits: short });
  assert.equal(show(await rig.check()), "");
});

test("the one further resume has no answer: there is no third", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, id = rig.world.ids["alpha"]!;
  cluster.faults = [fault("refused", at("capture", "bravo")), fault("refused", resumeOf("alpha")), fault("lost-before", resumeOf("alpha"))];
  const result = await rig.fork("one", "attention", { limits });
  assert.deepEqual(resumes(rig, "alpha"), ["refused (injected) while paused", "unanswered while paused"]);
  assert.deepEqual([result?.doubts, journal(rig).retried, phase(rig, "alpha")], [["the resume of alpha: no answer", leftPaused("alpha", id)], ["alpha"], "paused"]);
  const [later] = await rig.coordinator({ limits }).recover();
  assert.deepEqual([later?.outcome, asked(rig, "alpha").length], ["attention", 2]);
  await rig.rest({ limits });
  assert.equal(show(await rig.check()), "");
});

// ------------------------------------------------------------ a journal that cannot be written

test("the one further resume is not sent if the journal cannot name it first; and not later either, when every writing works again", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig;
  cluster.faults = [fault("refused", at("capture", "bravo")), fault("refused", resumeOf("alpha"))];
  // One writing fails, and only that one: the first that names the further resume.
  let naming = 0;
  const storage = breaking(rig.state, { what: "journal", when: "before", hits: (_n, j) => (j!.retried?.length ?? 0) > 0 && ++naming === 1 });
  const began = performance.now(), result = await rig.fork("one", "attention", { limits });
  storage.heal();
  assert.ok(performance.now() - began < limits.recovery, "the way back had three seconds, and did not use them to try again");
  assert.deepEqual([storage.seen.hit, naming], [true, 1], "that writing was tried once");
  assert.deepEqual(resumes(rig, "alpha"), ["refused (injected) while paused"]);
  assert.match(result!.errors.join("\n"), /^original alpha \(\S+\): resume alpha: not asked, because the one further resume of alpha after the cluster's clear no could not be written: EIO; what is paused stays paused, and this run does not try again/m);
  assert.deepEqual([result?.doubts, phase(rig, "alpha")], [undefined, "paused"]);
  for (const name of NAMES.slice(1)) assert.deepEqual([phase(rig, name), resumes(rig, name)], ["running", ["taken while paused"]], name);
  // On disk as it is: its pause was answered, its resume refused, and nothing more was asked of it.
  assert.deepEqual([journal(rig).outcome, journal(rig).pauseAsked, journal(rig).paused, journal(rig).retried], ["attention", true, ["alpha"], undefined]);
  assert.equal(show(await rig.check({ attention: true })), "");
  await byTheOperator(rig, "alpha", 1);
});

test("on the way forward, no resume is sent if the end of the claims cannot be written first; and none later by that run, when every writing works again", once, async () => {
  const rig = await Rig.group(make);
  // One writing fails, and only that one: the first of the state in which the originals are resumed, which is the one that gives up the four claims.
  let resuming = 0;
  const storage = breaking(rig.state, { what: "journal", when: "before", hits: (_n, j) => j!.state === "resuming" && ++resuming === 1 });
  const began = performance.now(), result = await rig.fork("one", "attention", { limits });
  storage.heal();
  assert.ok(storage.seen.hit && resuming > 1, "one writing failed, and later ones of the way back worked");
  assert.ok(performance.now() - began < limits.recovery, "the way back had three seconds, and did not use them to try again");
  assert.equal(NAMES.flatMap((name) => asked(rig, name)).length, 0, "no resume was asked");
  assert.match(result!.errors[0]!, /^resume alpha, bravo, carol, delta: not asked, because the end of the claim to the pause could not be written: EIO; what is paused stays paused, and this run does not try again/);
  for (const name of NAMES) assert.ok(result!.errors.some((e) => e.startsWith(`original ${name} (`) && e.includes("could not be written: EIO")), name);
  assert.deepEqual([result?.doubts, NAMES.map((name) => phase(rig, name))], [undefined, NAMES.map(() => "paused")]);
  assert.deepEqual([journal(rig).outcome, journal(rig).pauseAsked, [...journal(rig).paused!].sort(), journal(rig).retried], ["attention", true, NAMES, undefined]);
  assert.equal(show(await rig.check({ attention: true })), "");
  // A later run does not take the claims over; on the operator's word each is resumed, with one request.
  const [later] = await rig.coordinator({ limits }).recover();
  assert.deepEqual([later?.outcome, later?.errors, later?.doubts], ["attention", [], [UNRECORDED, ...NAMES.map((name) => leftPaused(name, rig.world.ids[name]!))]]);
  assert.equal(NAMES.flatMap((name) => asked(rig, name)).length, 0);
  await rig.coordinator({ limits, exclusive: true }).recover();
  for (const name of NAMES) assert.deepEqual([phase(rig, name), resumes(rig, name)], ["running", ["taken while paused"]], name);
  await rig.noted({ limits }, true);
  assert.equal(show(await rig.check()), "");
});

for (const exclusive of [false, true]) test(`on the way back, one writing that fails ${exclusive ? "is tried again on the caller's word that nobody else pauses these machines: every original is resumed" : "leaves the original it was for paused, and that run does not try again; the others are resumed"}`, once, async () => {
  const rig = await Rig.group(make), { cluster } = rig;
  cluster.faults = [fault("refused", at("capture", "bravo"))];
  // One writing fails, and only that one: the first of the way back that gives up a claim.
  let giving = 0;
  const storage = breaking(rig.state, { what: "journal", when: "before", hits: (_n, j) => j!.errors.length > 0 && j!.pauseAsked && j!.paused!.length < 4 && ++giving === 1 });
  const result = await rig.fork("one", exclusive ? "rolled-back" : "attention", { limits, ...(exclusive ? { exclusive } : {}) });
  storage.heal();
  assert.ok(storage.seen.hit);
  const left = NAMES.filter((name) => phase(rig, name) === "paused");
  if (exclusive) {
    assert.deepEqual([left, result?.doubts], [[], undefined]);
    for (const name of NAMES) assert.deepEqual(resumes(rig, name), ["taken while paused"], name);
    assert.equal(show(await rig.check()), "");
    return;
  }
  assert.equal(left.length, 1, "the one whose claim could not be given up on disk");
  const [name] = left;
  assert.deepEqual(NAMES.map((n) => resumes(rig, n)), NAMES.map((n) => (n === name ? [] : ["taken while paused"])));
  assert.deepEqual(result!.errors.filter((e) => e.startsWith("original ")).length, 1);
  assert.match(result!.errors.join("\n"), new RegExp(`^original ${name} \\(\\S+\\): resume ${name}: not asked, because the end of the claim to the pause could not be written: EIO; what is paused stays paused, and this run does not try again`, "m"));
  assert.deepEqual([result?.doubts, journal(rig).pauseAsked, journal(rig).paused, journal(rig).retried], [undefined, true, [name], undefined]);
  assert.equal(show(await rig.check({ attention: true })), "");
  await byTheOperator(rig, name!, 0);
});

// ------------------------------------------------------------ the caller's word

test("on the caller's word that nobody else pauses these machines a paused original is asked again for as long as it is paused, as before", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig;
  cluster.faults = [fault("refused", at("capture", "bravo")), fault("refused", resumeOf("alpha")), fault("refused", resumeOf("alpha")), fault("lost-before", resumeOf("alpha"))];
  const result = await rig.fork("one", undefined, { limits, exclusive: true });
  assert.deepEqual(resumes(rig, "alpha"), ["refused (injected) while paused", "refused (injected) while paused", "unanswered while paused", "taken while paused"]);
  assert.ok(asked(rig, "alpha").every((r) => r.exclusive));
  assert.deepEqual([phase(rig, "alpha"), result?.doubts], ["running", ["the resume of alpha: no answer"]]);
  await rig.rest({ limits, exclusive: true });
  assert.equal(show(await rig.check()), "");
});
