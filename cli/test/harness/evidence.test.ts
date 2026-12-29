// The records of a fork have to show that it was made as it should be: the real coordinator's are accepted, and each change to them is found.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { coordinatorProblems } from "../../../bench/evidence.ts";
import { recordLost, runReliability, type ReliabilityChecks } from "../../../bench/reliability.ts";
import { Store } from "../../src/store.ts";
import type { Event, ForkResult } from "../../src/types.ts";
import { load, once, Rig } from "../fake/support.ts";

type Any = any; // eslint-disable-line -- what is changed here has no right type any more
const make = await load();
const good: ReliabilityChecks = { afterRemoval: async () => [{ name: "stand-in", ok: true, detail: "", mandatory: true }] };

test("the coordinator's own records are accepted, and each thing missing or changed in them is found", once, async (t) => {
  const rig = await Rig.group(make), fork = (await rig.fork("one", "complete"))!;
  assert.match((await coordinatorProblems(rig.state, fork)).join(), /removal/, "not removed yet");
  await rig.coordinator().remove("one");
  assert.deepEqual(await coordinatorProblems(rig.state, fork), []);

  const path = (name: string) => join(rig.state, name === "journal" ? `operations/${fork.operation}.json` : `evidence/${fork.operation}/${name}`);
  const changed = async (what: string, name: string, change: (text: string) => string | undefined, found: RegExp, answer: ForkResult = fork) => t.test(what, async () => {
    const was = readFileSync(path(name), "utf8"), now = change(was);
    assert.notEqual(now, was);
    if (now === undefined) unlinkSync(path(name));
    else writeFileSync(path(name), now);
    try {
      assert.match((await coordinatorProblems(rig.state, answer)).join("; "), found);
    } finally {
      writeFileSync(path(name), was);
    }
  });
  const json = (change: (value: Any) => void) => (text: string) => {
    const value = JSON.parse(text);
    change(value);
    return JSON.stringify(value);
  };
  const events = (change: (all: Any[]) => Any[] | void) => (text: string) => {
    const all = text.trimEnd().split("\n").map((l) => JSON.parse(l) as Event);
    return (change(all) ?? all).map((e) => JSON.stringify(e) + "\n").join("");
  };
  const nth = (all: Any[], what: string, n = 0) => all.filter((e) => e.type === "call" && e.what === what)[n];
  const generation = `${fork.operation}-1`, member = fork.members[0]!.name;

  for (const name of ["result.json", "agents.json", "events.jsonl", "journal"]) {
    await changed(`${name} is not there`, name, () => undefined, /missing or unreadable/);
    await changed(`${name} is cut`, name, (s) => s.slice(0, -20), /missing or unreadable/);
  }
  for (const name of ["result.json", "agents.json", "journal"]) for (const [what, text] of [["null", "null"], ["a list", "[]"], ["empty", "{}"]] as const) {
    await changed(`${name} is ${what}`, name, () => text, /missing or unreadable/);
  }
  await changed("events that are none", "events.jsonl", () => "{}\n{}\n", /missing or unreadable/);
  await changed("the originals were not read as paused", "agents.json", json((v) => { v.machines.paused[member].phase = "running"; }), /every original paused/);
  await changed("the originals were not read as running", "agents.json", json((v) => { delete v.machines.resumed; }), /machines\.resumed is missing/);
  await changed("another connection in the fork", "agents.json", json((v) => { v.active[member].status.flows[0].local_port += 1; }), /connections of .* are not the same/);
  await changed("a closed connection in the fork", "agents.json", json((v) => { v.active[member].status.flows[0].state = "closed"; }), /connections of .* are not the same/);
  await changed("another point", "events.jsonl", events((all) => { nth(all, "point ready").id = "pnt_other"; }), /points that were ready are not those/);
  await changed("another machine in the fork", "journal", json((j) => { j.owned.find((o: Any) => o.key === `machine-${member}`).id = "mch_other"; }), /machines are not those of the journal/);
  for (const what of ["read original", "agent status", "read fork"]) {
    await changed(`no ${what}`, "events.jsonl", events((all) => all.filter((e) => e.what !== what)), new RegExp(`does not show ${what} of every member`));
  }
  await changed("a journal of another fork", "journal", json((j) => { j.fork = "other"; }), /not of this fork/);
  await changed("another answer", "result.json", json((r) => { r.timings.total += 1; }), /not what the coordinator answered/);
  await changed("something is still there", "journal", json((j) => { j.owned[0].state = "asked"; }), /everything was removed/);
  await changed("a resume that was asked a second time", "journal", json((j) => { j.retried = [member]; }), /a resume was asked a second time: /);
  await changed("a list of such resumes that is no list of names", "journal", json((j) => { j.retried = [1]; }), /retried/);
  await changed("a member was not armed", "agents.json", json((v) => { v["armed-1"][member].status.gate = "open"; }), /armed with its gate closed/);
  await changed("a member is missing", "agents.json", json((v) => { delete v["armed-1"][member]; }), /armed-1\.\w+ is missing/);
  await changed("expired during the capture", "agents.json", json((v) => { v.resumed[member].status.phase = "expired"; }), /still armed after/);
  await changed("not released", "agents.json", json((v) => { v[`released-${generation}`][member].worker = "running"; }), /originals released/);
  await changed("a fork's agent that is not ready", "agents.json", json((v) => { v.active[member].ready = false; }), /fork active/);
  await changed("a connection fewer", "agents.json", json((v) => { v.active[member].status.flows.pop(); }), /fork active/);
  await changed("a pause is not recorded", "events.jsonl", events((all) => all.filter((e) => e !== nth(all, "pause"))), /one pause for each/);
  await changed("a pause had no answer", "events.jsonl", events((all) => { nth(all, "pause").outcome = "unknown"; }), /one pause for each/);
  await changed("something else was paused", "events.jsonl", events((all) => { nth(all, "pause").id = "mch_other"; }), /"pause" was asked of/);
  await changed("a point was not ready", "events.jsonl", events((all) => { nth(all, "point ready").outcome = "unknown"; }), /one point ready for each/);
  await changed("a pause before the last arming", "events.jsonl", events((all) => { nth(all, "pause").took += 500; }), /before every member had been armed/);
  await changed("a capture before the last pause", "events.jsonl", events((all) => { nth(all, "make point").took += 500; }), /before every original was paused/);
  await changed("a resume before the last point", "events.jsonl", events((all) => { nth(all, "resume").took += 500; }), /before every point was ready/);
  await changed("a release before the last resume", "events.jsonl", events((all) => { nth(all, "release").took += 500; }), /before all had been resumed/);
  await changed("a release of a fork", "events.jsonl", events((all) => { nth(all, "release").id = fork.members[0]!.fork; }), /originals alone|one release/);
  await changed("a state is missing", "events.jsonl", events((all) => all.filter((e) => e.what !== "captured")), /in their order/);
  await changed("no removal", "events.jsonl", events((all) => all.filter((e) => e.what !== "recovered")), /show the removal/);
  // What a reading said, not only that there was one (finding 8 of the review of 3add957).
  const reading = (when: "before" | "paused" | "resumed" | "last", change: (e: Any) => void) => events((all) => {
    const own = all.filter((e) => e.type === "call" && e.what === "read original" && e.member === member), pause = nth(all, "pause").ms, resume = nth(all, "resume").ms;
    const found = { before: own.filter((e) => e.ms <= pause), paused: own.filter((e) => e.ms > pause && e.ms < resume), resumed: own.filter((e) => e.ms > resume).slice(0, 1), last: own.slice(-1) }[when];
    assert.ok(found.length > 0, when);
    found.forEach(change);
  });
  await changed("read as paused before its pause", "events.jsonl", reading("before", (e) => { e.detail = "paused"; }), /not read as running each time before its pause/);
  await changed("read as running after its pause", "events.jsonl", reading("paused", (e) => { e.detail = "running"; }), /not read as paused/);
  await changed("made to run by somebody after its pause", "events.jsonl", reading("paused", (e) => { e.detail = "paused, wanted running"; }), /not read as paused/);
  await changed("read as paused after its resume", "events.jsonl", reading("resumed", (e) => { e.detail = "paused"; }), /not read as running, and staying so/);
  await changed("paused again before the release", "events.jsonl", reading("last", (e) => { e.detail = "paused"; }), /not read as running, and staying so/);
  await changed("never seen to run before the release, only made to", "events.jsonl", events((all) => {
    const resume = nth(all, "resume").ms;
    for (const e of all) if (e.what === "read original" && e.member === member && e.ms > resume) e.detail = "paused, wanted running";
  }), /not read as running, and staying so/);
  await changed("a reading that says nothing", "events.jsonl", reading("last", (e) => { delete e.detail; }), /does not say how it was/);
  await changed("a reading of another state", "events.jsonl", reading("last", (e) => { e.detail = "failed"; }), /does not say how it was/);
  await changed("a reading of another machine", "events.jsonl", reading("last", (e) => { e.id = "mch_other"; }), /of another machine/);
  await changed("a reading without its time", "events.jsonl", reading("last", (e) => { delete e.took; }), /missing or unreadable/);
  await changed("a fork's machine read as paused", "events.jsonl", events((all) => { nth(all, "read fork").detail = "paused"; }), /machine of the fork was not read as running/);
  await changed("a point that was not ready", "events.jsonl", events((all) => { nth(all, "point ready").detail = `not ready, of ${fork.members[0]!.original}`; }), /point was not ready/);
  await changed("a point of another original", "events.jsonl", events((all) => { const e = nth(all, "point ready"); e.detail = `ready, of ${fork.members.find((m) => m.name !== e.member)!.original}`; }), /point was not ready, or is of another/);
  await changed("a resume that was refused", "events.jsonl", events((all) => { nth(all, "resume").outcome = "refused"; }), /one resume for each/);
  await changed("a resume that is not recorded", "events.jsonl", events((all) => all.filter((e) => e !== nth(all, "resume"))), /one resume for each/);
  await changed("a pause twice", "events.jsonl", events((all) => all.flatMap((e) => (e === nth(all, "pause") ? [e, e] : [e]))), /one pause for each/);
  await changed("events in another order", "events.jsonl", events((all) => { const n = all.indexOf(nth(all, "pause")); return [...all.slice(0, n), all[n + 1], all[n], ...all.slice(n + 2)].map((e, i) => (i === n ? { ...e, ms: e.ms + 5 } : e)); }), /order of their times/);
  await changed("an event of another state", "events.jsonl", events((all) => { nth(all, "make point").state = "armed"; }), /another state than the one it is in/);
  await changed("an event of another operation", "events.jsonl", events((all) => { nth(all, "make point").operation = "op-0000000000000000"; }), /not all of this operation/);
  await changed("an original paused after the end", "events.jsonl", events((all) => [...all, { ...nth(all, "pause"), state: all.at(-1).state }]), /touched again after/);
  await changed("a failure on the way", "events.jsonl", events((all) => { const n = all.indexOf(nth(all, "resume")); return [...all.slice(0, n), { ...all[n + 1], type: "note", what: "failed", detail: "x", outcome: undefined, took: undefined }, ...all.slice(n)]; }), /shows a failure or a recovery/);
  await changed("a thing that only the journal has", "journal", json((j) => { j.owned.push({ key: "disk-other", kind: "disk", id: "dsk_other", state: "gone" }); }), /not what events.jsonl shows to have been made/);
  await changed("a thing that was found by its marks", "journal", json((j) => { j.owned[0].inferred = true; }), /does not have what a fork of this group makes/);
  await changed("another network", "journal", json((j) => { j.network.id = "net_other"; }), /not the one that was made/);
  await t.test("a time that is missing", async () => {
    const said = { ...fork, timings: { ...fork.timings, active: null } };
    assert.match((await coordinatorProblems(rig.state, said as Any)).join(), /lacks a time/);
  });
  await t.test("a re-arm that the answer does not name", async () => {
    const said = { ...fork, rearms: [{ generation, reason: "connection-opening" as const, states: {} }] };
    assert.match((await coordinatorProblems(rig.state, said)).join(), /armed-2 is missing/);
  });
});

test("the records of a fork that was re-armed are accepted too", once, async () => {
  const rig = await Rig.group(make);
  rig.cluster.agents = { bravo: { opening: (arm) => (arm <= 1 ? { SYN_SENT: 1 } : {}) } };
  const fork = (await rig.fork("one", "complete"))!;
  assert.equal(fork.rearms.length, 1);
  await rig.coordinator().remove("one");
  assert.deepEqual(await coordinatorProblems(rig.state, fork), []);
  // And each part of the first arming is needed.
  const folder = join(rig.state, "evidence", fork.operation), said = readFileSync(join(folder, "agents.json"), "utf8"), events = readFileSync(join(folder, "events.jsonl"), "utf8");
  const without = async (change: (v: Any) => void, found: RegExp) => {
    const value = JSON.parse(said);
    change(value);
    writeFileSync(join(folder, "agents.json"), JSON.stringify(value));
    assert.match((await coordinatorProblems(rig.state, fork)).join(), found);
    writeFileSync(join(folder, "agents.json"), said);
  };
  await without((v) => { delete v["armed-1"]; }, /armed-1 is missing/);
  await without((v) => { delete v[`released-${fork.operation}-1`]; }, /released-op-\w+-1 is missing/);
  await without((v) => { v["armed-1"].bravo.status.skipped.not_established = {}; }, /re-arm 1 was not for/);
  const lines = events.trimEnd().split("\n").map((l) => JSON.parse(l) as Event);
  for (const [what, found] of [["arm", /one arm of generation 1/], ["release", /one release of generation 1/]] as const) {
    const gone = lines.findIndex((e) => e.type === "call" && e.what === what);
    writeFileSync(join(folder, "events.jsonl"), lines.filter((_, i) => i !== gone).map((e) => JSON.stringify(e) + "\n").join(""));
    assert.match((await coordinatorProblems(rig.state, fork)).join(), found);
  }
  // The review's own change: the reading after the first arming was released says paused.
  const second = lines.findLastIndex((e) => e.type === "state" && e.what === "arming");
  for (const [detail, found] of [["paused", /not read as running/], [undefined, /does not say how it was/]] as const) {
    let hit = 0;
    writeFileSync(join(folder, "events.jsonl"), lines.map((e, i) => (i < second && e.what === "read original" && e.member === "alpha" && ++hit ? { ...e, detail } : e)).map((e) => JSON.stringify(e) + "\n").join(""));
    assert.ok(hit > 0);
    assert.match((await coordinatorProblems(rig.state, fork)).join(), found);
  }
  writeFileSync(join(folder, "events.jsonl"), events);
  assert.deepEqual(await coordinatorProblems(rig.state, fork), []);
});

// The review of d152f7d: each of these was accepted. What an agent says at one step is held against what it said at the others, and when each request began
// against when what it waits for was answered.
test("records that contradict each other between the steps of a fork, or in the order of its requests, are found", once, async (t) => {
  const rig = await Rig.group(make);
  rig.cluster.agents = { bravo: { opening: (arm) => (arm <= 1 ? { SYN_SENT: 1 } : {}) } };
  const fork = await rig.coordinator().fork({ group: "shop", name: "one", check: async () => ({ ok: true, detail: "fine" }) });
  assert.deepEqual([fork.outcome, fork.rearms.length], ["complete", 1]);
  await rig.coordinator().remove("one");
  assert.deepEqual(await coordinatorProblems(rig.state, fork, true), []);
  const path = (name: string) => join(rig.state, name === "journal" ? `operations/${fork.operation}.json` : `evidence/${fork.operation}/${name}`);
  const changed = (what: string, name: string, change: (value: Any) => void, found: RegExp) => t.test(what, async () => {
    const was = readFileSync(path(name), "utf8"), lines = name.endsWith("jsonl"), value = lines ? was.trimEnd().split("\n").map((l) => JSON.parse(l)) : JSON.parse(was);
    change(value);
    const now = lines ? value.map((e: Any) => JSON.stringify(e) + "\n").join("") : JSON.stringify(value);
    assert.notEqual(now, was, "nothing was changed");
    writeFileSync(path(name), now);
    try {
      assert.match((await coordinatorProblems(rig.state, fork, true)).join("; "), found);
    } finally {
      writeFileSync(path(name), was);
    }
  });
  const released = `released-${fork.operation}-2`, call = (all: Any[], what: string, more: (e: Any) => boolean = () => true) => all.find((e) => e.type === "call" && e.what === what && more(e));
  const entered = (all: Any[], state: string) => all.find((e) => e.type === "state" && e.what === state).ms;

  // What the agents said.
  await changed("a fork whose count of reports is zero", "agents.json", (v) => { v.active.alpha.status.sequence = 0; }, /three reports of the fork of alpha/);
  await changed("a fork whose reports did not go on", "agents.json", (v) => { v.sequences.alpha[1] = v.sequences.alpha[0]; }, /three reports of the fork of alpha/);
  await changed("a fork with two reports only", "agents.json", (v) => { v.sequences.alpha.shift(); }, /three reports of the fork of alpha/);
  await changed("a fork whose first report is that of its arming", "agents.json", (v) => { v.sequences.alpha[0] = v["armed-2"].alpha.status.sequence; }, /three reports of the fork of alpha/);
  await changed("no counts of a fork's reports", "agents.json", (v) => { delete v.sequences; }, /sequences is missing/);
  await changed("a connection that was closed when it was armed", "agents.json", (v) => { v["armed-2"].alpha.status.flows[0].state = "closed"; }, /a connection that it says is closed/);
  await changed("another socket after the capture", "agents.json", (v) => { v.resumed.alpha.status.flows[0].inode += 501; }, /not the report that it gave before the pause/);
  await changed("a connection that opens after the capture", "agents.json", (v) => { v.resumed.alpha.status.skipped.not_established.SYN_SENT = 4; }, /not the report that it gave before the pause/);
  await changed("another report after the capture", "agents.json", (v) => { v.resumed.alpha.status.sequence += 1; }, /not the report that it gave before the pause/);
  await changed("an agent that was told no machine", "agents.json", (v) => { v.resumed.alpha.configured_machine = null; }, /still armed after the capture/);
  await changed("an agent that was told another machine", "agents.json", (v) => { v["armed-2"].alpha.configured_machine = v["armed-2"].bravo.configured_machine; }, /armed with its gate closed/);
  await changed("a fork's agent that was told a machine of nobody", "agents.json", (v) => { v.active.alpha.configured_machine = "mch_other"; }, /fork active/);
  await changed("another peer at the release", "agents.json", (v) => { v[released].alpha.status.flows[0].peer = "alien"; }, /not its next report after its arming/);
  await changed("another socket at the release", "agents.json", (v) => { v[released].alpha.status.flows[0].inode += 1; }, /not its next report after its arming/);
  await changed("a connection closed at the release", "agents.json", (v) => { v[released].alpha.status.flows[0].state = "closed"; }, /not its next report after its arming/);
  await changed("a release that is not the next report", "agents.json", (v) => { v[released].alpha.status.sequence += 1; }, /not its next report after its arming/);
  await changed("other connections left out at the release", "agents.json", (v) => { v[released].alpha.status.skipped.outside += 1; }, /not its next report after its arming/);
  await changed("another peer at the release of the arming that was given up", "agents.json", (v) => { v[`released-${fork.operation}-1`].alpha.status.flows[0].peer = "alien"; }, /release from generation 1 is not its next report/);
  await changed("another socket in the fork", "agents.json", (v) => { v.active.alpha.status.flows[0].inode += 1; }, /does not have the sockets/);
  await changed("other connections left out in the fork", "agents.json", (v) => { v.active.alpha.status.skipped.other_local += 1; }, /says otherwise what was left out/);
  await changed("a watchdog of its own for one member", "journal", (j) => {
    const arm = j.generations[0].arm, config = JSON.parse(Buffer.from(arm.alpha, "base64").toString("utf8"));
    arm.alpha = Buffer.from(JSON.stringify({ ...config, max_gate_seconds: 1 })).toString("base64");
  }, /same watchdog/);

  // The caller's check.
  await changed("a check that says it failed", "events.jsonl", (all) => { all.find((e: Any) => e.what === "check").detail = "failed: isolation breached"; }, /not that it passed/);
  await changed("a check without its verdict", "events.jsonl", (all) => { all.find((e: Any) => e.what === "check").detail = "fine"; }, /not that it passed/);
  await t.test("no check, where the caller gave one", async () => {
    const without = (await rig.fork("two", "complete"))!;
    await rig.coordinator().remove("two");
    assert.deepEqual(await coordinatorProblems(rig.state, without), []);
    assert.match((await coordinatorProblems(rig.state, without, true)).join("; "), /does not show the check of the fork/);
  });

  // When each request began.
  await changed("an agent asked before the originals had been read", "events.jsonl", (all) => { const e = call(all, "agent status", (x) => x.state === "planned"); e.took = e.ms; }, /"agent status" was asked in planned before/);
  await changed("the addresses read before the agents had answered", "events.jsonl", (all) => { const e = call(all, "read networks"); e.took = e.ms; }, /"read networks" or "read machines" was asked in planned before/);
  await changed("a network asked for before the addresses were known", "events.jsonl", (all) => { const e = call(all, "make network"); e.took = e.ms; }, /"make network" was asked in planned before/);
  await changed("an agent asked how it was before its arming was answered", "events.jsonl", (all) => {
    const arm = call(all, "arm", (x) => x.member === "alpha"), e = call(all, "agent status", (x) => x.member === "alpha" && x.state === "arming");
    e.took = Math.round((e.ms - arm.ms + arm.took / 2) * 10) / 10;
  }, /something was asked of alpha before what had been asked of it before was answered/);
  await changed("an agent asked after the capture before every original ran", "events.jsonl", (all) => { const e = call(all, "agent status", (x) => x.state === "resuming"); e.took = e.ms - entered(all, "resuming"); }, /"agent status" was asked in resuming before/);
  await changed("a disk awaited before it was made", "events.jsonl", (all) => { const e = call(all, "disk ready"); e.took = e.ms - entered(all, "copying"); }, /"disk ready" was asked in copying before/);
  await changed("a machine made before it was prepared", "events.jsonl", (all) => { const e = call(all, "make machine"); e.took = e.ms - entered(all, "creating"); }, /"make machine" was asked in creating before/);
  await changed("a machine read before it was made", "events.jsonl", (all) => { const e = call(all, "running"); e.took = e.ms - entered(all, "creating"); }, /"running" or "read fork" was asked in creating before/);
  await changed("a point awaited before the answer that named it", "events.jsonl", (all) => {
    const e = call(all, "point ready"), note = all.find((x: Any) => x.type === "note" && x.what === "made" && x.id === e.id);
    note.ms = e.ms; // told only when the look at it had ended
    all.splice(all.indexOf(e) + 1, 0, ...all.splice(all.indexOf(note), 1));
  }, /before the answer that made it/);

  // The removal.
  await changed("a machine removed before the look at it", "events.jsonl", (all) => { const e = call(all, "remove machine"); e.took = e.ms; }, /does not show machine-\w+ \(\S+\) removed/);
  await changed("a machine stopped before the listing", "events.jsonl", (all) => { const e = call(all, "stop"); e.took = e.ms; }, /did not ask each thing after a listing/);
  await changed("the last listing before anything was removed", "events.jsonl", (all) => { const e = all.findLast((x: Any) => x.what === "list owned"); e.took = e.ms; }, /did not ask each thing after a listing, and list again after all/);
  await changed("a disk removed while the machines were", "events.jsonl", (all) => {
    const last = all.findLast((x: Any) => x.what === "remove machine"), e = call(all, "look at", (x) => fork.members.every((m) => m.fork !== x.id) && all.indexOf(x) > all.indexOf(last));
    e.took = Math.round((e.ms - last.ms + last.took / 2) * 10) / 10;
  }, /the removal asked something of a disk before the answers about what goes before it/);
  assert.deepEqual(await coordinatorProblems(rig.state, fork, true), []);
});

// And the runner counts none of them: the records are judged after the checks, whatever those answered.
test("a fork whose agents' records contradict each other is no success of the runner", once, async () => {
  const changes: Record<string, (v: Any) => void> = {
    "three reports of the fork": (v) => { v.active.alpha.status.sequence = 0; },
    "not the report that it gave before the pause": (v) => { v.resumed.alpha.status.flows[0].inode += 501; },
    "not its next report after its arming": (v) => { v[Object.keys(v).findLast((k) => k.startsWith("released-"))!].alpha.status.flows[0].peer = "alien"; },
  };
  for (const [found, change] of Object.entries(changes)) {
    const rig = await Rig.group(make), outDir = mkdtempSync(join(tmpdir(), "parallax-tampered-"));
    try {
      const { summary, attemptsPath } = await runReliability({ coordinator: rig.coordinator(), cloud: rig.cluster, group: "shop", required: 1, maxAttempts: 1, handleSigint: false, outDir, coordinatorState: rig.state, checks: {
        afterRemoval: async (_n, _dir, fork) => {
          const path = join(rig.state, "evidence", fork.operation, "agents.json"), value = JSON.parse(readFileSync(path, "utf8"));
          change(value);
          writeFileSync(path, JSON.stringify(value));
          return [{ name: "stand-in", ok: true, detail: "", mandatory: true }];
        },
      } });
      assert.deepEqual([summary.successes, summary.met], [0, false], found);
      assert.match(readFileSync(attemptsPath, "utf8"), new RegExp(`coordinator-evidence: [^"]*${found}`), found);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }
});

test("a fork whose own records contradict its answer is no success of the runner, at the pause, at the resume and at a re-arm", once, async () => {
  for (const [state, detail] of [["pausing", "running"], ["resuming", "paused"], ["arming", "paused"]] as const) {
    const rig = await Rig.group(make), outDir = mkdtempSync(join(tmpdir(), "parallax-tampered-"));
    if (state === "arming") rig.cluster.agents = { bravo: { opening: (n) => (n === 1 ? { SYN_SENT: 1 } : {}) } };
    let hit = 0;
    try {
      const { summary, attemptsPath } = await runReliability({ coordinator: rig.coordinator(), cloud: rig.cluster, group: "shop", required: 1, maxAttempts: 1, handleSigint: false, outDir, coordinatorState: rig.state, checks: {
        afterRemoval: async (_n, _dir, fork) => {
          const path = join(rig.state, "evidence", fork.operation, "events.jsonl"), all = readFileSync(path, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as Any);
          for (const e of all) if (e.state === state && e.what === "read original" && e.member === "alpha") { hit += 1; e.detail = detail; }
          writeFileSync(path, all.map((e) => JSON.stringify(e) + "\n").join(""));
          return [{ name: "stand-in", ok: true, detail: "", mandatory: true }];
        },
      } });
      assert.ok(hit > 0, state);
      assert.deepEqual([summary.successes, summary.met], [0, false], state);
      assert.match(readFileSync(attemptsPath, "utf8"), /coordinator-evidence: [^"]*not read as/, state);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }
});

test("a record that could not be written is remembered, and the fork does not count", once, async () => {
  const rig = await Rig.group(make);
  let broken = false;
  rig.cluster.onStart.push((r) => {
    if (r.method !== "capture" || broken) return;
    broken = true;
    const folder = join(rig.state, "evidence", readdirSync(join(rig.state, "evidence"))[0]!);
    renameSync(folder, `${folder}.away`); // a file in its place: no event can be written
    writeFileSync(folder, "");
    setTimeout(() => { unlinkSync(folder); renameSync(`${folder}.away`, folder); }, 3);
  });
  const fork = (await rig.fork("one", "complete"))!;
  await rig.coordinator().remove("one");
  assert.match((await coordinatorProblems(rig.state, fork)).join(), /could not write all of its records/);
});

test("the runner does not count without the records, and does with them", once, async () => {
  const rig = await Rig.group(make), outDir = mkdtempSync(join(tmpdir(), "parallax-evidence-test-"));
  const options = { coordinator: rig.coordinator(), cloud: rig.cluster, group: "shop", checks: good, required: 2, handleSigint: false } as const;
  try {
    await assert.rejects(runReliability({ ...options, outDir }), /state directory/);
    const met = await runReliability({ ...options, outDir: join(outDir, "met"), coordinatorState: rig.state });
    assert.equal(met.summary.met, true, readFileSync(met.attemptsPath, "utf8"));
    const elsewhere = await runReliability({ ...options, outDir: join(outDir, "elsewhere"), coordinatorState: outDir, maxAttempts: 1, forkPrefix: "other" });
    assert.equal(elsewhere.summary.successes, 0);
    // Nor one fork counted twice, by a coordinator that gives the same answer again.
    const [first] = readFileSync(met.attemptsPath, "utf8").split("\n").map((l) => (l ? JSON.parse(l) : undefined));
    const stub = { ...options.coordinator, fork: async (r: Any) => { await r.begun?.(first.fork.operation); return first.fork; }, remove: async () => first.removal };
    const again = await runReliability({ ...options, coordinator: stub as Any, outDir: join(outDir, "again"), coordinatorState: rig.state, maxAttempts: 3 });
    assert.deepEqual([again.summary.attempts, again.summary.successes, again.summary.met], [3, 1, false]);
    // A line that claims success and has no such check is not believed later either.
    const line = structuredClone(first);
    line.checks = line.checks.filter((c: Any) => c.name !== "coordinator-evidence");
    line.attempt = 3;
    appendFileSync(met.attemptsPath, JSON.stringify(line) + "\n");
    await assert.rejects(runReliability({ ...options, outDir: join(outDir, "met"), coordinatorState: rig.state }), /contradicts itself/);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("a journal that could not be written during the removal does not count", once, async () => {
  const rig = await Rig.group(make), fork = (await rig.fork("one", "complete"))!, write = Store.prototype.writeJournal;
  let failed = false;
  Store.prototype.writeJournal = async function (j) {
    if (!failed && j.owned.some((o) => o.state === "gone")) {
      failed = true;
      throw new Error("EIO");
    }
    return write.call(this, j);
  };
  try {
    assert.equal((await rig.coordinator().remove("one")).outcome, "removed");
  } finally {
    Store.prototype.writeJournal = write;
  }
  assert.ok(failed);
  assert.match((await coordinatorProblems(rig.state, fork)).join("; "), /has errors.*EIO.*could not write all/);
});

test("the re-arms of an attempt whose runner was killed are published", once, async () => {
  const rig = await Rig.group(make), out = mkdtempSync(join(tmpdir(), "parallax-lost-"));
  try {
    rig.cluster.agents = { bravo: { opening: (n: number) => (n === 1 ? { SYN_SENT: 1 } : {}) } };
    const fork = (await rig.fork("rel-1", "complete"))!, path = join(rig.state, "operations", `${fork.operation}.json`);
    assert.equal(fork.rearms.length, 1);
    mkdirSync(join(out, "attempts", "attempt-0001"), { recursive: true });
    writeFileSync(join(out, "attempts", "attempt-0001", "operation.json"), JSON.stringify({ version: 1, attempt: 1, group: fork.group, fork: "rel-1", operation: fork.operation }));
    // Once with the coordinator's answer in the journal, once as if it had died before.
    for (const result of [fork, null]) {
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), result }));
      rmSync(join(out, "attempts.jsonl"), { force: true });
      const [lost] = await recordLost(out, fork.group, "rel", true, rig.state);
      assert.equal(lost!.success, false);
      assert.equal(lost!.fork.operation, fork.operation);
      assert.deepEqual(lost!.fork.rearms, fork.rearms);
    }
    // Decided and noted, but killed before the second arming: that was no re-arm.
    const journal = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...journal, generations: journal.generations.slice(0, 1) }));
    rmSync(join(out, "attempts.jsonl"));
    assert.equal((await recordLost(out, fork.group, "rel", true, rig.state))[0]!.fork.rearms.length, 0);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
