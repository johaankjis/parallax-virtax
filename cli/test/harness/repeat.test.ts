// Twenty forks and removals of the same originals, one after another.
import assert from "node:assert/strict";
import { test } from "node:test";
import { journals } from "../fake/check.ts";
import { load, once, Rig, show } from "../fake/support.ts";

const make = await load();

test("20 forks in a row: nothing grows, every generation is new, the originals keep their connections", once, async () => {
  const rig = await Rig.group(make);
  const coordinator = rig.coordinator();
  const inventory = () => JSON.stringify(rig.cluster.items());
  const connections = () => [...rig.cluster.originals.keys()].map((id) => {
    const answer = rig.cluster.machinesById.get(id)!.agent.handle("Status", new TextEncoder().encode("{}"));
    return (JSON.parse(new TextDecoder().decode(answer)) as { status: { flows: unknown } | null }).status?.flows;
  });
  const before = inventory();
  const flows: unknown[] = [];
  const ranges: string[] = [];
  for (let n = 1; n <= 20; n++) {
    const result = await rig.bounded(coordinator.fork({ group: "shop", name: "again" }), `fork ${n}`);
    assert.equal(result?.outcome, "complete", `fork ${n}: ${result?.errors.join("; ")}`);
    rig.up(result);
    ranges.push(journals(rig.state).find((j) => j.id === result.operation)!.network!.range);
    flows.push(connections());
    const removed = await rig.bounded(coordinator.remove("again"), `remove ${n}`);
    assert.equal(removed?.outcome, "removed", removed?.errors.join("; "));
    await rig.cluster.quiesce();
    assert.equal(inventory(), before, `after fork ${n} something is left or gone`);
  }
  for (const each of flows) assert.deepEqual(each, flows[0]);
  const all = journals(rig.state);
  assert.equal(all.length, 20);
  assert.equal(new Set(all.flatMap((j) => j.generations.map((g) => g.id))).size, 20, "a generation is never used twice");
  assert.equal(new Set(all.map((j) => j.tag)).size, 20);
  assert.ok(ranges.every(Boolean));
  assert.equal((await coordinator.recover()).length, 0, "nothing to recover");
  assert.equal(show(await rig.check()), "");
});

test("several forks up at once take ranges and addresses of their own", once, async () => {
  const rig = await Rig.group(make);
  const coordinator = rig.coordinator();
  for (const name of ["one", "two", "three"]) assert.equal((await rig.bounded(coordinator.fork({ group: "shop", name }), name))?.outcome, "complete");
  const all = journals(rig.state);
  assert.equal(new Set(all.map((j) => j.network!.range)).size, 3);
  assert.equal(new Set(all.flatMap((j) => j.members.map((m) => m.new))).size, 12);
  for (const name of ["two", "one", "three"]) assert.equal((await rig.bounded(coordinator.remove(name), name))?.outcome, "removed");
  assert.equal(show(await rig.check()), "");
});
