// Ordering and barriers in a successful fork of four members.
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { test } from "node:test";
import { journals } from "../fake/check.ts";
import { MUTATING } from "../fake/cluster.ts";
import type { Request } from "../fake/cluster.ts";
import * as scenario from "../fake/scenarios.ts";
import { load, Rig, show, syncs } from "../fake/support.ts";
import { MEMBERS } from "../fake/world.ts";

const make = await load();

test("a fork keeps its barriers, its journal and its originals", async () => {
  const rig = await Rig.group(make);
  const seen: string[] = [];
  let writes = 0;
  const synced = syncs.count;
  const result = await rig.bounded(rig.coordinator({ onJournal: () => { writes++; } }).fork({
    group: "shop", name: "one",
    check: async (fork) => { seen.push(...fork.members.map((m) => `${m.name} ${m.connections}`)); return { ok: true, detail: "" }; },
  }), "fork");
  assert.ok(result);
  assert.equal(result.outcome, "complete", result.errors.join("; "));
  assert.equal(result.reached, "complete");
  assert.deepEqual(result.rearms, []);
  assert.deepEqual(seen, MEMBERS.map((m) => `${m} 2`));
  rig.up(result);
  assert.ok(syncs.count - synced >= writes, `${syncs.count - synced} syncs for ${writes} journal writes`);
  assert.equal(show(await rig.check()), "");

  const log = rig.cluster.log;
  const of = (method: string) => log.filter((r) => r.method === method);
  const before = (a: Request[], b: Request[], what: string) => assert.ok(a.length && b.length && Math.max(...a.map((r) => r.end!)) < Math.min(...b.map((r) => r.start)), what);
  assert.equal(of("pause").length, 4);
  before(of("agent.Arm"), of("pause"), "armed before paused");
  before(of("pause"), of("capture"), "paused before captured");
  before(of("pointReady").filter((r) => r.start < of("resume")[0]!.start), of("resume"), "points ready before resumed");
  before(of("resume"), of("agent.Release"), "resumed before released");
  before(of("agent.Release"), of("createFork"), "released before forked");
  for (const r of of("agent.Release")) assert.ok(rig.cluster.originals.has(r.target), "Release to an original only");
  for (const r of of("createFork")) assert.ok((r.args as { nets: { egress: unknown }[] }).nets.every((n) => n.egress === false), "no egress");
  for (const member of MEMBERS) {
    assert.equal(of("capture").filter((r) => r.member === member).length, 1);
    assert.equal(of("createFork").filter((r) => r.member === member).length, 1);
  }
  assert.equal(of("copyDisk").length, 5, "one copy of every block");

  const [journal] = journals(rig.state);
  assert.ok(journal);
  assert.equal(journal.state, "complete");
  assert.equal(journal.outcome, "complete");
  assert.equal(journal.pauseAsked, false);
  assert.match(journal.id, /^op-[0-9a-f]{16}$/);
  assert.equal(journal.tag, `parallax-${journal.id}`);
  assert.equal(journal.owned.filter((o) => o.state === "made").length, 1 + 4 + 5 + 4);
  assert.equal(statSync(rig.state).mode & 0o777, 0o700);
});

test("a check that says no removes the fork", async () => {
  for (const check of [async () => ({ ok: false, detail: "no rows" }), async () => { throw new Error("broke"); }]) {
    const rig = await Rig.group(make);
    const result = await rig.bounded(rig.coordinator().fork({ group: "shop", name: "one", check }), "fork");
    assert.equal(result?.outcome, "rolled-back");
    assert.equal(result.reached, "checking");
    assert.equal(show(await rig.check()), "");
  }
});

test("the clean scenario, with one member slow to pause", async () => {
  assert.equal(show(await scenario.clean(make)), "");
});

test("remove takes everything the fork owns and nothing else", async () => {
  const rig = await Rig.group(make);
  await rig.fork("one", "complete");
  const removed = await rig.bounded(rig.coordinator().remove("one"), "remove");
  assert.equal(removed?.outcome, "removed", removed?.errors.join("; "));
  assert.equal(show(await rig.check()), "");
});

test("list, status and group removal", async () => {
  const rig = await Rig.group(make);
  const coordinator = rig.coordinator();
  await rig.fork("one", "complete");
  assert.equal((await coordinator.list()).length, 1);
  const status = await coordinator.status("one");
  assert.equal(status.outcome, "complete");
  assert.deepEqual(status.members.map((m) => [m.name, m.phase, m.ready]).sort(), MEMBERS.map((m) => [m, "running", true]));
  await assert.rejects(coordinator.fork({ group: "shop", name: "one" }), { name: "UsageError" });
  await assert.rejects(coordinator.removeGroup("shop"), "a group with a fork stays");
  await coordinator.remove("one");
  await coordinator.removeGroup("shop");
  await assert.rejects(coordinator.fork({ group: "shop", name: "two" }), { name: "UsageError" });
  assert.equal(show(await rig.check()), "");
});

test("members are found by ID or by the one name, and wrong use starts nothing", async () => {
  const rig = new Rig(make);
  const coordinator = rig.coordinator();
  const group = await coordinator.createGroup("named", { x: "alpha", y: rig.world.ids["bravo"]! });
  assert.deepEqual(group.members.map((m) => m.machine).sort(), [rig.world.ids["alpha"], rig.world.ids["bravo"]].sort());
  rig.cluster.addMachine("twin", { tags: ["t"] });
  rig.cluster.addMachine("twin", { tags: ["t"] });
  for (const [name, machines] of [["a", { x: "twin", y: "alpha" }], ["b", { x: "nobody", y: "alpha" }]] as const) {
    await assert.rejects(coordinator.createGroup(name, machines), { name: "UsageError" });
  }
  await assert.rejects(coordinator.fork({ group: "nothing", name: "one" }), { name: "UsageError" });
  await assert.rejects(coordinator.fork({ group: "named", name: "No Such Name!" }), { name: "UsageError" });
  // A group's creation may read, also each agent's status; it changes nothing.
  assert.deepEqual(rig.cluster.log.filter((r) => MUTATING.has(r.method)).map((r) => r.method), []);
});
