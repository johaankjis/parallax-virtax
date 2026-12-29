// Only what carries the operation's marks is changed or removed.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Journal } from "../../src/types.ts";
import { journals } from "../fake/check.ts";
import * as scenario from "../fake/scenarios.ts";
import { load, once, Rig, show } from "../fake/support.ts";
import { decoy, labels } from "../fake/world.ts";

const make = await load();

test("foreign things with exactly our names", once, async () => assert.equal(show(await scenario.sameNames(make)), ""));
test("protected machines", once, async () => assert.equal(show(await scenario.protectedMachines(make)), ""));

/** Plants, once the operation has an ID, things that carry part of its marks, then ends the fork in `how`. */
async function partly(how: "rolled-back" | "removed"): Promise<Rig> {
  const rig = await Rig.group(make);
  const { cluster, plant } = rig.world;
  let done = false;
  cluster.onStart.push((r) => {
    if (done || r.method !== "createNetwork") return;
    done = true;
    const { tag, key } = r.args as { tag: string; key: string };
    const ours = labels({ name: "", tag, key });
    const older = "parallax-op-1111111111111111";
    for (const member of ["alpha", "bravo"]) {
      const marks = labels({ name: "", tag, key: `machine-${member}` });
      decoy(rig.world, `label-only-${member}`, [], marks);
      decoy(rig.world, `older-tag-${member}`, [older], marks);
      decoy(rig.world, `longer-tag-${member}`, [`${tag}0`], marks);
      decoy(rig.world, `shorter-tag-${member}`, [tag.slice(0, -1)], marks);
      decoy(rig.world, `bare-id-${member}`, [tag.slice("parallax-".length)], marks);
      plant(cluster.addDisk(`disk-${member}`, [], labels({ name: "", tag, key: `disk-${member}-boot` })).id);
    }
    plant(cluster.addNetwork(`net-label-only`, undefined, [], ours).id);
    plant(cluster.addNetwork(`net-older-tag`, undefined, [older]).id);
  });
  if (how === "rolled-back") cluster.faults = [{ kind: "refused", ms: 0, fired: false, hits: (r) => r.method === "createFork" && r.member === "carol" }];
  await rig.fork("one", how === "removed" ? "complete" : "rolled-back");
  if (how === "removed") await rig.bounded(rig.coordinator().remove("one"), "remove");
  return rig;
}

for (const how of ["rolled-back", "removed"] as const) {
  test(`only the label, or a tag that is nearly ours: untouched when ${how}`, once, async () => {
    const rig = await partly(how);
    assert.equal(journals(rig.state)[0]?.outcome, how);
    assert.equal(show(await rig.check()), "");
  });
}

test("labels inherited from an original do not make a thing ours, and ours are set over them", once, async () => {
  const rig = await Rig.group(make);
  // The originals carry parallax-key and parallax-operation labels of their own; one point of them is older than any fork.
  await rig.fork("one", "complete");
  const [journal] = journals(rig.state);
  for (const item of rig.cluster.items(journal!.tag)) {
    if (item.kind === "disk" && rig.cluster.disks.get(item.id)?.frozen) continue;
    assert.equal(item.labels["parallax-operation"], journal!.id, `${item.kind} ${item.name}`);
  }
  await rig.bounded(rig.coordinator().remove("one"), "remove");
  assert.equal(show(await rig.check()), "");
});

test("members that are used elsewhere keep what is theirs", once, async () => {
  const rig = await Rig.group(make);
  const { cluster, ids, plant } = rig.world;
  const lan = [...cluster.nets.values()].find((n) => n.name === "lan")!;
  const neighbour = cluster.addMachine("neighbour", { network: lan, ip: "10.1.0.50" });
  plant(neighbour.id);
  plant(cluster.addPoint(cluster.machinesById.get(ids["bravo"]!)!, "bravo-by-hand").id);
  // Two groups with a machine in common could pause it for two forks at once.
  await assert.rejects(rig.coordinator().createGroup("second", { a: ids["alpha"]!, b: neighbour.id }), { name: "UsageError" });
  await rig.fork("one", "complete");
  const other = await rig.bounded(rig.coordinator().fork({ group: "shop", name: "two" }), "a second fork beside the first");
  assert.equal(other?.outcome, "complete", other?.errors.join("; "));
  await rig.bounded(rig.coordinator().remove("one"), "remove one");
  assert.equal(cluster.items(`parallax-${other.operation}`).filter((i) => i.kind === "machine").length, 4, "the other fork stays");
  await rig.bounded(rig.coordinator().remove("two"), "remove two");
  assert.equal(show(await rig.check()), "");
});

// ---------------------------------------------------------------- a record that is wrong, and things that look like ours

/** The journal on disk, changed there: a record that went wrong, however that came about. */
function rewrite(rig: Rig, change: (j: Journal) => void): Journal {
  const j = journals(rig.state)[0]!;
  change(j);
  writeFileSync(join(rig.state, "operations", `${j.id}.json`), JSON.stringify(j));
  return j;
}
const own = (j: Journal, key: string) => j.owned.find((o) => o.key === key)!;
const there = (rig: Rig, id: string) => rig.cluster.items().some((item) => item.id === id);
const asked = (rig: Rig, id: string) => rig.cluster.log.filter((r) => r.target === id && /^(stop|remove)/.test(r.method)).map((r) => r.method);

/** Somebody else's thing with the operation's tag and labels for `key`: under another name, or under the very name, or under the name and elsewhere. */
const OTHERS: Readonly<Record<string, (rig: Rig, j: Journal, name: (key: string) => string) => { key: string; id: string; also?: string[] }>> = {
  "a machine with the marks and another name": (rig, j) => {
    const m = rig.cluster.addMachine("another-user", { tags: [j.tag], labels: labels({ name: "", tag: j.tag, key: "machine-alpha" }) });
    return { key: "machine-alpha", id: m.id, also: [m.blocks[0]!.disk] };
  },
  "a machine with the marks and the name, on another network": (rig, j, name) => {
    const lan = [...rig.cluster.nets.values()].find((n) => n.name === "lan")!;
    const m = rig.cluster.addMachine(name("machine-alpha"), { network: lan, ip: "10.1.0.77", tags: [j.tag], labels: labels({ name: "", tag: j.tag, key: "machine-alpha" }) });
    return { key: "machine-alpha", id: m.id, also: [m.blocks[0]!.disk] };
  },
  "a disk with the marks and another name": (rig, j) => ({ key: "disk-alpha-boot", id: rig.cluster.addDisk("somebody-else", [j.tag], labels({ name: "", tag: j.tag, key: "disk-alpha-boot" })).id }),
  "a point with the marks and the name, of another machine": (rig, j, name) =>
    ({ key: "point-alpha", id: rig.cluster.addPoint(rig.cluster.machinesById.get(rig.world.ids["bravo"]!)!, name("point-alpha"), [j.tag], labels({ name: "", tag: j.tag, key: "point-alpha" })).id }),
  "a network with the marks and the name, of another range": (rig, j, name) => ({ key: "network", id: rig.cluster.addNetwork(name("network"), "10.99.0.0/24", [j.tag], labels({ name: "", tag: j.tag, key: "network" })).id }),
};

for (const [what, make$] of Object.entries(OTHERS)) test(`a record that names ${what} is not followed: it stays, and that is said`, once, async () => {
  const rig = await Rig.group(make), { plant } = rig.world;
  await rig.fork("one", "complete");
  const before = journals(rig.state)[0]!, other = make$(rig, before, (key) => `one-${key}`), real = own(before, other.key).id!;
  for (const id of [other.id, ...(other.also ?? [])]) plant(id);
  rewrite(rig, (j) => {
    own(j, other.key).id = other.id;
    if (other.key === "network") j.network = { ...j.network!, id: other.id };
  });
  const removed = await rig.bounded(rig.coordinator().remove("one"), "remove");
  assert.equal(removed?.outcome, "attention");
  assert.match(removed!.errors.join("; "), new RegExp(`${other.key} \\(${other.id}\\): it does not have the marks .* and is not removed|${other.key}: .* are both what its request would have made`));
  assert.deepEqual([there(rig, other.id), asked(rig, other.id)], [true, []], "nothing was asked of the other's thing");
  assert.ok(there(rig, real), "and the one that the operation made is still there: nobody can say from the record that it is");
  // Running it again changes nothing.
  const again = await rig.bounded(rig.coordinator().recover(), "recover");
  assert.deepEqual([again?.[0]?.outcome, there(rig, other.id), asked(rig, other.id)], ["attention", true, []]);
  assert.equal(show(await rig.check({ attention: true })), "");
});

for (const key of ["machine-alpha", "disk-alpha-boot", "network"]) test(`two things that are both what the request of ${key} would have made: neither is removed, until one of them is no longer marked`, once, async () => {
  const rig = await Rig.group(make), { cluster, plant } = rig.world;
  await rig.fork("one", "complete");
  const j = journals(rig.state)[0]!, real = own(j, key).id!, marks = labels({ name: "", tag: j.tag, key });
  const twin = key === "network" ? cluster.addNetwork("one-network", undefined, [j.tag], marks)
    : key === "disk-alpha-boot" ? cluster.addDisk(`one-${key}`, [j.tag], marks)
      : cluster.addMachine(`one-${key}`, { tags: [j.tag], labels: marks }); // on no network: nothing says where it is
  plant(twin.id);
  if ("blocks" in twin) plant(twin.blocks[0]!.disk);
  const removed = await rig.bounded(rig.coordinator().remove("one"), "remove");
  assert.equal(removed?.outcome, "attention");
  assert.match(removed!.errors.join("; "), new RegExp(`${key}: (${real} and ${twin.id}|${twin.id} and ${real}) are both what its request would have made, and it made one; what is there is not removed`));
  assert.deepEqual([there(rig, real), there(rig, twin.id), asked(rig, real), asked(rig, twin.id)], [true, true, [], []]);
  // Whoever says that the other is theirs takes its marks away: then the one on record is the only one, and goes.
  Object.assign(twin, { tags: [], labels: {} });
  plant(twin.id);
  const [after] = (await rig.bounded(rig.coordinator().recover(), "recover"))!;
  assert.deepEqual([after?.outcome, there(rig, real), there(rig, twin.id)], ["removed", false, true]);
  assert.equal(show(await rig.check()), "");
});

test("a network that a group's machines are on is never removed, whatever a record says", once, async () => {
  const rig = await Rig.group(make);
  await rig.fork("one", "complete");
  const lan = [...rig.cluster.nets.values()].find((n) => n.name === "lan")!;
  Object.assign(lan, { name: "one-network" });
  const j = rewrite(rig, (changed) => {
    lan.tags.push(changed.tag);
    Object.assign(lan.labels, labels({ name: "", tag: changed.tag, key: "network" }));
    own(changed, "network").id = lan.id;
  });
  rig.world.plant(lan.id);
  const removed = await rig.bounded(rig.coordinator().remove("one"), "remove");
  assert.equal(removed?.outcome, "attention");
  assert.match(removed!.errors.join("; "), /it is protected and is not removed|are both what its request would have made/);
  assert.deepEqual([there(rig, lan.id), asked(rig, lan.id)], [true, []]);
  assert.equal(j.group.network, lan.id);
});
