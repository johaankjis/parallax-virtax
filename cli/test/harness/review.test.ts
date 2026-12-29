// What the independent reviews of f7bf09c, 716247b, b8ba968, 196ba72, 5dc06a7, fb9e77d, 5a2ca55, 7e53e59 and 7bcfa72 found (failing storage, and deaths after it: storage.test.ts), each as it was reproduced.
// What they found about requests without an answer was answered, up to 3c9c231, by waiting for a time after which such a request was taken to have failed.
// Nothing shows that, and the tenth review showed three ways past it. Those tests are gone with the rule; what stands in their place is here where the
// situation is one of these reviews', and in doubt.test.ts, which has the tenth review's reproductions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { setTimeout as sleep } from "node:timers/promises";
import type { Client } from "virtax";
import { Store } from "../../src/store.ts";
import { VirtaxCloud, virtaxCloud } from "../../src/cloud.ts";
import { CloudError, type Cloud, type Journal, type Setup } from "../../src/types.ts";
import { journals } from "../fake/check.ts";
import { MUTATING } from "../fake/cluster.ts";
import { at, DEAD_PID, Death, fault } from "../fake/faults.ts";
import { leftPaused, load, NOT_ADOPTED, once, Rig, show, SMALL } from "../fake/support.ts";

type Any = any; // eslint-disable-line -- marks are changed here as no code may
const make = await load();

test("a request that is begun is given up only at its own time limit: when the fork has answered, nothing of it is still being sent", once, async () => {
  const rig = await Rig.group(make), cancel = new AbortController();
  rig.cluster.faults = [fault("never", at("pause", "bravo"))];
  rig.cluster.onStart.push((r) => { if (r.method === "pause" && r.member === "bravo") setTimeout(() => cancel.abort(), 2); });
  const began = performance.now(), result = await rig.fork("one", "attention", {}, cancel.signal);
  // Cancelled 2 ms after the pause was asked. Giving it up then would have made an answer that was on its way into a request nobody knows of.
  assert.ok(performance.now() - began >= SMALL.request);
  assert.ok(rig.cluster.log.filter((r) => r.method === "pause").every((r) => r.end !== null));
  assert.deepEqual([result!.cancelled, result!.doubts], [true, ["the pause of bravo: no answer"]]);
  // So nobody has to wait for this process, or to ask whether it still sends: what it knows is in the journal, and another process goes by that alone.
  assert.equal(journals(rig.state)[0]!.owner, null);
  const [seen] = await rig.coordinator().recover();
  assert.deepEqual([seen?.outcome, seen?.errors, seen?.actions], ["attention", [], []]);
  assert.equal((await rig.coordinator().acknowledge("one")).outcome, "rolled-back");
  assert.equal(show(await rig.check()), "");
});

test("another thread of the same process leaves alone a fork that is being made", once, async () => {
  const rig = await Rig.group(make);
  rig.cluster.faults = [fault("slow", at("pointReady", "bravo"), 400)];
  const forking = rig.fork("one", "complete");
  while (!rig.cluster.log.some((r) => r.method === "pointReady" && r.member === "bravo")) await sleep(2);
  const before = rig.cluster.log.filter((r) => MUTATING.has(r.method)).length;
  const thread = new Worker(`
    const { workerData: [module, state], parentPort } = require("node:worker_threads");
    import(module).then(async ({ coordinator }) => parentPort.postMessage(await coordinator({ cloud: {}, state }).recover()));
  `, { eval: true, workerData: [new URL("../../src/coordinator.ts", import.meta.url).href, rig.state] });
  const [seen] = await new Promise<{ outcome: string; actions: string[]; errors: string[] }[]>((yes, no) => thread.once("message", yes).once("error", no));
  await thread.terminate();
  assert.deepEqual(seen, { operation: journals(rig.state)[0]!.id, before: "running", outcome: "running", actions: [], errors: [] });
  assert.equal(rig.cluster.log.filter((r) => MUTATING.has(r.method)).length, before);
  await forking;
  assert.equal(show(await rig.check()), "");
});

test("what is made late and listed later still is not passed over: the fork is not said to be over, and the next recovery finds it", once, async () => {
  const rig = await Rig.group(make), before = rig.cluster.nets.size;
  rig.cluster.faults = [fault("late", at("createNetwork", "-"), 120), ...Array.from({ length: 80 }, (_, n) => fault("lag", at("list", "-", n + 1), 115))];
  const result = await rig.fork("one", "attention");
  // The look after `settle` was too early for it. It proves nothing, and nothing is concluded from it.
  assert.deepEqual(result!.doubts, ["the making of network: no answer, and nothing with its marks is there"]);
  await rig.cluster.quiesce();
  assert.equal(rig.cluster.nets.size, before + 1, "it was made after all");
  // Found by its marks, which prove nothing: it stays until the operator says that it is this fork's. Then nothing else is in doubt.
  const [found] = await rig.coordinator().recover();
  assert.equal(found?.outcome, "attention");
  assert.match(found!.errors.join(), NOT_ADOPTED);
  assert.equal(rig.cluster.nets.size, before + 1);
  const [seen] = await rig.coordinator({ adopt: true }).recover();
  assert.deepEqual([seen?.outcome, seen?.actions, seen?.errors, seen?.doubts], ["rolled-back", ["removed network"], [], undefined]);
  assert.equal(rig.cluster.nets.size, before);
  assert.equal(show(await rig.check()), "");
});

test("an answer from before an Arm landed does not say that no gate is held", once, async () => {
  const rig = await Rig.group(make), bravo = rig.world.ids["bravo"], cancel = new AbortController();
  rig.cluster.faults = [fault("late", at("agent.Arm", "bravo"), 100)];
  rig.cluster.onStart.push((r) => { if (r.method === "agent.Arm" && r.member === "bravo") setTimeout(() => cancel.abort(), 2); });
  let held = false;
  const cloud = new Proxy(rig.cluster as Cloud, { get(target, name) {
    const value = Reflect.get(target, name) as unknown;
    if (name === "agent") return async (...words: Parameters<Cloud["agent"]>) => {
      const answer = target.agent(...words);
      if (held || words[0] !== bravo || !words[1].endsWith("Release")) return answer;
      held = true;
      await answer.catch(() => {});
      await sleep(SMALL.settle + 40); // on its way back for longer than anything can still land
      return answer;
    };
    return typeof value === "function" ? value.bind(target) : value;
  } });
  await rig.fork("one", "rolled-back", { cloud }, cancel.signal);
  assert.ok(held);
  assert.equal(show(await rig.check()), "");
});

test("one fork name in two groups at once: one is made, the other refused", once, async () => {
  const rig = new Rig(make), { ids } = rig.world;
  rig.cluster.connections.splice(1, 2); // none between the two groups
  await rig.coordinator().createGroup("left", { alpha: ids["alpha"]!, bravo: ids["bravo"]! });
  await rig.coordinator().createGroup("right", { carol: ids["carol"]!, delta: ids["delta"]! });
  const both = await Promise.allSettled(["left", "right"].map((group) => rig.coordinator().fork({ group, name: "dup" })));
  assert.equal(both.filter((b) => b.status === "fulfilled" && b.value.outcome === "complete").length, 1, JSON.stringify(both));
  assert.match(String((both.find((b) => b.status === "rejected") as PromiseRejectedResult).reason), /fork dup exists/);
  assert.equal((await rig.coordinator().remove("dup")).outcome, "removed");
});

test("a wait leaves no event stream behind", once, async () => {
  const given: AbortSignal[] = [], arrived = async (...words: unknown[]) => { given.push((words.at(-1) as { signal: AbortSignal }).signal); return { arrived: {} }; };
  const cloud = new VirtaxCloud({ machine: { until: arrived, stop: arrived } } as unknown as Client), call = { signal: new AbortController().signal };
  // A pause and a resume are asked without a wait, and so open none (see the adapter's test below).
  for (const what of ["running", "stop"] as const) await cloud[what]("mch_1", call);
  assert.deepEqual(given.map((s) => s.aborted), [true, true]);
});

test("a pause that lands while the gate is being opened is seen and said, and the original is left to the operator's word", once, async () => {
  for (const ms of [5, 15, 40, 90]) {
    const rig = await Rig.group(make), bravo = rig.world.ids["bravo"]!;
    rig.cluster.faults = [fault("late", at("pause", "bravo"), ms), fault("slow", at("agent.Release", "bravo"), 40)];
    const result = await rig.fork("one", "attention");
    assert.deepEqual(result!.doubts, ["the pause of bravo: no answer", leftPaused("bravo", bravo)], `${ms} ms`);
    assert.equal(rig.cluster.machinesById.get(bravo)!.phase, "paused");
    assert.ok(!rig.cluster.log.some((r) => r.method === "resume" && r.target === bravo), "a pause that is seen has no name on it");
    await rig.rest();
    assert.equal(show(await rig.check()), "", `${ms} ms`);
  }
});

test("a point that turns up while another one is being removed", once, async () => {
  const rig = await Rig.group(make);
  rig.cluster.faults = [fault("late", at("capture", "bravo"), 60), fault("slow", at("removePoint", undefined), SMALL.settle + 50)];
  const cancel = new AbortController();
  rig.cluster.onStart.push((r) => { if (r.method === "capture" && r.member === "bravo") setTimeout(() => cancel.abort(), 20); });
  await rig.fork("one", "rolled-back", { adopt: true }, cancel.signal);
  assert.equal(show(await rig.check()), "");
});

test("marks that were copied, or taken away: nothing of somebody else's is removed", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig;
  const result = (await rig.fork("one", "complete"))!;
  const [first, second] = result.members.map((m) => cluster.machinesById.get(m.fork)!);
  const copy = cluster.addMachine("copy", { tags: [...first!.tags], labels: { ...first!.labels } });
  const taken = [...second!.tags];
  second!.tags = [];
  const removed = await rig.coordinator().remove("one");
  assert.equal(removed.outcome, "attention");
  assert.match(removed.errors.join(), /does not have the marks/);
  assert.ok(cluster.machinesById.has(copy.id), "the copy stays");
  assert.ok(cluster.machinesById.has(second!.id), "what lost its marks stays");
  assert.ok(!cluster.machinesById.has(first!.id), "our own goes");
  second!.tags = taken;
  assert.equal((await rig.coordinator().recover())[0]?.outcome, "removed");
  assert.ok(cluster.machinesById.has(copy.id), "the copy still stays");
});

test("marks that were taken away are missed also when the listings lag", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, result = (await rig.fork("one", "complete"))!;
  const machine = cluster.machinesById.get(result.members[0]!.fork)!;
  machine.tags = [];
  cluster.faults = [1, 2, 3].map((n) => fault("lag", at("list", "-", n), 60_000));
  const removed = await rig.coordinator().remove("one");
  assert.equal(removed.outcome, "attention");
  assert.match(removed.errors.join(), /does not have the marks/);
  assert.equal(cluster.machinesById.get(machine.id)?.phase, "running");
});

for (const [when, kind, ms] of [["both there at once", "lost-after", 0], ["ours after the other", "late", 65]] as const) {
  test(`two things with the marks of one unanswered request, ${when}: neither is removed`, once, async () => {
    const rig = await Rig.group(make), { cluster } = rig, cancel = new AbortController();
    cluster.faults = [fault(kind, at("createNetwork", "-"), ms)];
    let name = "";
    cluster.onStart.push((r) => {
      if (r.method !== "createNetwork") return;
      const { tag, key } = r.args as { tag: string; key: string };
      name = `one-${key}`;
      cluster.addNetwork(name, undefined, [tag], { "parallax-operation": tag.replace("parallax-", ""), "parallax-key": key });
      if (kind === "late") setTimeout(() => cancel.abort(), 5);
    });
    const result = await rig.fork("one", "attention", { adopt: true }, cancel.signal), nets = () => [...cluster.nets.values()].filter((n) => n.tags.includes(journals(rig.state)[0]!.tag));
    assert.match(result!.errors.join(), /only one can be ours/);
    assert.equal(nets().length, 2);
    // Somebody says which is theirs by taking its marks away.
    Object.assign(nets()[0]!, { tags: [], labels: {} });
    assert.equal((await rig.coordinator().recover())[0]?.outcome, "attention", "that one alone has the marks now does not make it ours");
    assert.equal(nets().length, 1);
    assert.equal((await rig.coordinator({ adopt: true }).recover())[0]?.outcome, "rolled-back");
    assert.deepEqual([nets().length, [...cluster.nets.values()].filter((n) => n.name === name).length], [0, 1]);
  });
}

test("an inferred thing is not removed when another one has turned up, at once or after its removal", once, async () => {
  for (const refusedFirst of [true, false]) {
    const rig = await Rig.group(make), { cluster } = rig;
    cluster.faults = [fault("lost-after", at("createNetwork", "-")), ...(refusedFirst ? Array.from({ length: 900 }, (_, n) => fault("refused", at("removeNetwork", "*", n + 1))) : [])];
    const first = (await rig.fork("one", refusedFirst ? "attention" : "rolled-back", { adopt: true, limits: { ...SMALL, recovery: 700, request: 100 } }))!, tag = `parallax-${first.operation}`;
    cluster.faults = [];
    cluster.addNetwork("one-network", undefined, [tag], { "parallax-operation": first.operation, "parallax-key": "network" });
    const before = cluster.nets.size;
    const [again] = await rig.coordinator({ adopt: true }).recover();
    assert.equal(again?.outcome, "attention");
    assert.match(again!.errors.join(), /only one can be ours/);
    assert.equal(cluster.nets.size, before);
  }
});

test("a thing that loses its key, or its marks while it is being stopped, stays", once, async () => {
  for (const when of ["before", "stopping"] as const) {
    const rig = await Rig.group(make), result = (await rig.fork("one", "complete"))!, machine = rig.cluster.machinesById.get(result.members[0]!.fork)!;
    if (when === "before") machine.labels = { "parallax-operation": result.operation };
    else rig.cluster.onEnd.push((r) => { if (r.method === "stop" && r.target === machine.id) machine.tags = []; });
    assert.equal((await rig.coordinator().remove("one")).outcome, "attention");
    assert.ok(rig.cluster.machinesById.has(machine.id), when);
  }
});

test("a thing without an answer that has our marks and another name is not passed over", once, async () => {
  const rig = await Rig.group(make);
  rig.cluster.faults = [fault("lost-after", at("createNetwork"))];
  rig.cluster.onEnd.push((r) => { if (r.method === "createNetwork") Object.assign([...rig.cluster.nets.values()].at(-1)!, { name: "renamed" }); });
  const before = rig.cluster.nets.size, result = await rig.fork("one", "attention");
  assert.match(result!.errors.join(), /named "renamed"/);
  assert.equal(rig.cluster.nets.size, before + 1);
});

test("two disks that would have one key are refused before anything is paused", once, async () => {
  const rig = await Rig.group(make, { members: ["a", "a-b"] });
  Object.assign(rig.cluster.machinesById.get(rig.world.ids["a"]!)!.blocks[1]!, { name: "b-boot" });
  const from = rig.cluster.log.length, result = await rig.fork("one", "rolled-back");
  assert.match(result!.errors.join(), /disk-a-b-boot/);
  assert.ok(!rig.cluster.log.slice(from).some((r) => ["pause", "copyDisk", "createNetwork"].includes(r.method)));
});

test("a resume without an answer may still undo another's pause: the end is not reported, however often it is looked at", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, limits = { ...SMALL, request: 100 };
  cluster.faults = [fault("refused", at("capture", "alpha")), fault("late", at("resume", "alpha"), 120)];
  const result = await rig.fork("one", "attention", { limits });
  assert.deepEqual(result!.doubts, ["the resume of alpha: no answer"]);
  await cluster.quiesce();
  for (const time of ["first", "second"]) {
    const [again] = await rig.coordinator({ limits }).recover();
    assert.deepEqual([again?.outcome, again?.errors, again?.actions], ["attention", [], []], time);
    assert.deepEqual(again?.doubts, ["a pause or a resume of the originals: the process that asked for them did not record that every one had its answer"], time);
  }
  await assert.rejects(rig.coordinator({ limits }).fork({ group: "shop", name: "two" }), /fork one of shop was not finished; run parallax recover first, and then parallax acknowledge one/);
  const closed = await rig.coordinator({ limits }).acknowledge("one");
  assert.deepEqual([closed.outcome, closed.doubts], ["rolled-back", undefined]);
  assert.equal(show(await rig.check()), "");
});

/** While `on` says so, writing a journal fails: before anything is written, or after it is there but may not last. */
async function failing<T>(on: (j: Journal) => boolean, when: "before" | "after", work: () => Promise<T>): Promise<T> {
  const write = Store.prototype.writeJournal;
  Store.prototype.writeJournal = async function (j) {
    const now = on(j);
    if (!now || when === "after") await write.call(this, j);
    if (now) throw new Error("EIO");
  };
  try {
    return await work();
  } finally {
    Store.prototype.writeJournal = write;
  }
}

test("an end that is not safely on disk is not reported as one", once, async () => {
  for (const when of ["before", "after"] as const) {
    const rig = await Rig.group(make);
    await rig.fork("one", "complete");
    const removed = await failing((j) => j.outcome === "removed", when, () => rig.coordinator().remove("one"));
    assert.equal(removed.outcome, "attention", when);
    assert.match(removed.errors.join(), /could not be written.*EIO/);

    const other = await Rig.group(make);
    other.cluster.faults = [fault("refused", at("capture", "alpha"))];
    const result = await failing((j) => j.errors.length > 0, when, () => other.fork("one", "attention"));
    assert.match(result!.errors.join(), /could not be written.*EIO/);
    assert.notEqual(journals(other.state)[0]!.outcome, "rolled-back");
    // No write of the way back had a good end, so no resume was sent. A later run goes by the journal alone, and cannot know that every request before it had
    // its answer: it reports the originals, and sends the resumes on the operator's word.
    const [strict] = await other.coordinator({ alive: () => false }).recover();
    assert.deepEqual([strict?.outcome, strict?.errors, strict?.actions.filter((a) => a.startsWith("resumed")).length, strict?.doubts?.length], ["attention", [], 0, 5], when);
    const [seen] = await other.coordinator({ alive: () => false, exclusive: true }).recover();
    assert.deepEqual([seen?.outcome, seen?.errors, seen?.actions.filter((a) => a.startsWith("resumed")).length], ["attention", [], 4], when);
    assert.match(seen!.doubts!.join(), /^a pause or a resume of the originals/);
    assert.equal((await other.coordinator({ alive: () => false }).acknowledge("one")).outcome, "rolled-back");
    assert.equal(show(await other.check()), "");
  }
});

test("one failed write of the end is made good, and remembered", once, async () => {
  const rig = await Rig.group(make);
  await rig.fork("one", "complete");
  let failed = 0;
  const removed = await failing((j) => j.outcome === "removed" && ++failed === 1, "after", () => rig.coordinator().remove("one"));
  assert.equal(removed.outcome, "removed");
  assert.ok(journals(rig.state)[0]!.evidenceLost);
});

test("a thing without an answer that lost one of its marks is not passed over either", once, async () => {
  for (const change of [(n: Any) => { delete n.labels["parallax-key"]; }, (n: Any) => { delete n.labels["parallax-operation"]; }, (n: Any) => { n.tags = []; }]) {
    const rig = await Rig.group(make);
    rig.cluster.faults = [fault("lost-after", at("createNetwork"))];
    rig.cluster.onEnd.push((r) => {
      if (r.method !== "createNetwork") return;
      const net: Any = [...rig.cluster.nets.values()].at(-1)!;
      net.labels = { ...net.labels };
      change(net);
    });
    const before = rig.cluster.nets.size, result = await rig.fork("one", "attention");
    assert.match(result!.errors.join(), /some of its marks/);
    assert.equal((await rig.coordinator().recover())[0]?.outcome, "attention");
    assert.equal(rig.cluster.nets.size, before + 1);
  }
});

test("what was found by its marks is not removed once it has another name", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig;
  cluster.faults = [fault("lost-after", at("createNetwork")), fault("refused", at("removeNetwork"))];
  cluster.onEnd.push((r) => { if (r.method === "removeNetwork") for (const n of cluster.nets.values()) if (n.id === r.target) Object.assign(n, { name: "theirs" }); });
  const before = cluster.nets.size;
  await rig.fork("one", "attention", { adopt: true });
  assert.equal(journals(rig.state)[0]!.owned[0]!.inferred, true, "it had been taken for ours");
  assert.equal((await rig.coordinator({ adopt: true }).recover())[0]?.outcome, "attention");
  assert.equal(cluster.nets.size, before + 1);
});

test("a point with another's key is not passed over, and what is in its place is not removed", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig;
  cluster.faults = [fault("lost-after", at("capture", "alpha"))];
  cluster.onEnd.push((r) => { if (r.method === "capture" && r.member === "alpha") for (const p of cluster.points.values() as Iterable<Any>) if (p.labels["parallax-key"] === "point-alpha") p.labels = { ...p.labels, "parallax-key": "point-bravo" }; });
  const before = cluster.points.size, result = await rig.fork("one", "attention");
  assert.match(result!.errors.join(), /may be ours/);
  assert.equal(cluster.points.size, before + 1);
});

test("points stay as long as a fork that cannot be stopped", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, result = (await rig.fork("one", "complete"))!, machine = result.members[0]!.fork, points = cluster.points.size;
  const stop = cluster.stop.bind(cluster);
  cluster.stop = async (id, call) => { if (id === machine) throw new CloudError("refused", "injected", "injected"); await stop(id, call); };
  assert.equal((await rig.coordinator({ limits: { ...SMALL, recovery: 300 } }).remove("one")).outcome, "attention");
  assert.ok(cluster.machinesById.has(machine));
  assert.equal(cluster.points.size, points);
  cluster.stop = stop;
  assert.equal((await rig.coordinator().recover())[0]?.outcome, "removed");
  assert.equal(show(await rig.check()), "");
});

test("a recovery that could not look for what may have been made does not say that all is well", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig;
  cluster.faults = [fault("lost-before", at("createNetwork"))];
  const result = await rig.fork("one", "attention");
  assert.deepEqual(result!.doubts, ["the making of network: no answer, and nothing with its marks is there"]);
  // Taken note of. The fork is over, and every later recovery still looks for what that request may make yet.
  assert.equal((await rig.coordinator().acknowledge("one")).outcome, "rolled-back");
  const list = cluster.list;
  cluster.list = async () => { throw new CloudError("unknown", "injected", "injected"); };
  assert.equal((await rig.coordinator().recover())[0]?.outcome, "attention");
  cluster.list = list;
  assert.deepEqual(await rig.coordinator().recover(), []);
  assert.equal(journals(rig.state)[0]!.outcome, "rolled-back");
});

test("a removal is of the fork that is there, also if the clock was set back since an older one of its name", once, async (t) => {
  const rig = await Rig.group(make);
  await rig.fork("one", "complete");
  await rig.coordinator().remove("one");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 60_000 });
  const again = (await rig.fork("one", "complete"))!;
  assert.equal((await rig.coordinator().status("one")).operation, again.operation);
  const removed = await rig.coordinator().remove("one");
  assert.deepEqual([removed.operation, removed.outcome], [again.operation, "removed"]);
  t.mock.timers.reset();
  assert.equal(show(await rig.check()), "");
});

const alive: NonNullable<Setup["alive"]> = (owner) => owner.pid !== DEAD_PID;

test("points stay while a machine that was protected meanwhile may be made of them", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig, death = new Death(rig.state, {});
  let forks = 0;
  cluster.onEnd.push((r) => { if (r.method === "createFork" && ++forks === 1) (death as Any).die(); }); // no answer has arrived yet
  void rig.coordinator({ cloud: death.wrap(cluster), onJournal: death.onJournal }).fork({ group: "shop", name: "one" });
  rig.state = await death.dead;
  await cluster.quiesce();
  const points = cluster.points.size, made = [...cluster.machinesById.values()].find((m) => m.name === "one-machine-alpha")!;
  const [result] = await rig.coordinator({ alive, adopt: true, protect: [...rig.world.protect, made.id], limits: { ...SMALL, recovery: 600 } }).recover();
  assert.equal(result?.outcome, "attention");
  assert.match(result!.errors.join(), /protected/);
  assert.equal(cluster.machinesById.get(made.id)?.phase, "running");
  assert.equal(cluster.points.size, points);
});

test("all recorded as gone is confirmed by a listing, whoever recorded it", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig;
  await rig.fork("one", "complete");
  const death = new Death(rig.state, {});
  const coordinator = rig.coordinator({ onJournal: (j) => {
    if (j.outcome !== "running" || !j.owned.every((o) => o.state === "gone")) return undefined;
    (death as Any).die();
    return new Promise<never>(() => {});
  } });
  void coordinator.remove("one");
  rig.state = await death.dead;
  const list = cluster.list;
  cluster.list = async () => { throw new CloudError("unknown", "injected", "injected"); };
  const limits = { ...SMALL, recovery: 300 };
  assert.equal((await rig.coordinator({ alive, limits }).recover())[0]?.outcome, "attention");
  cluster.list = list;
  assert.equal((await rig.coordinator({ alive }).recover())[0]?.outcome, "removed");
});

test("originals do not stay paused because of one failed write of the one who takes over; while none succeeds, none is resumed, and that is said (exclusive)", once, async () => {
  for (const on of [false, true]) {
    const rig = await Rig.group(make), { cluster } = rig;
    let paused = false;
    const death = new Death(rig.state, {});
    void rig.coordinator({ onJournal: (j) => {
      if (!(paused ||= j.state === "paused")) return undefined;
      (death as Any).die();
      return new Promise<never>(() => {});
    } }).fork({ group: "shop", name: "one" });
    rig.state = await death.dead;
    let failed = 0;
    const [result] = await failing(() => on || ++failed === 1, "before", () => rig.coordinator({ alive, exclusive: true }).recover());
    // Their pauses were answered, that is on record, and the operator's word is that nobody else pauses them. A writing that fails is tried again, and then they are resumed. While none succeeds no resume is
    // sent, because the claim to the pause would outlive it: that is said, the claim is kept, and the next recovery resumes them.
    assert.equal(result?.outcome, "attention");
    assert.equal(result?.errors.length === 0, !on, result?.errors.join());
    assert.equal(cluster.log.some((r) => r.method === "resume"), !on);
    for (const id of cluster.originals.keys()) assert.equal(cluster.machinesById.get(id)!.phase, on ? "paused" : "running");
    if (on) {
      assert.equal(result!.errors.filter((e) => /^original .*not asked, because the end of the claim to the pause could not be written: EIO/.test(e)).length, 4);
      const [again] = await rig.coordinator({ alive, exclusive: true }).recover();
      assert.deepEqual([again?.errors, again?.actions.filter((a) => a.startsWith("resumed")).length], [[], 4]);
      for (const id of cluster.originals.keys()) assert.equal(cluster.machinesById.get(id)!.phase, "running");
    }
    assert.ok((await rig.rest({ alive }, true)).length > 0);
    assert.equal(show(await rig.check()), "");
  }
});

/** A fork whose process dies on entering the state; the rig goes on with what it left. */
async function dies(rig: Rig, name: string, state: string): Promise<void> {
  const death = new Death(rig.state, {});
  void rig.coordinator({ cloud: death.wrap(rig.cluster), onJournal: (j) => {
    if (j.fork === name && j.state === state) (death as Any).die();
    return death.onJournal(j);
  } }).fork({ group: "shop", name });
  rig.state = await death.dead;
}
const phases = ({ cluster }: Rig) => [...cluster.originals.keys()].map((id) => cluster.machinesById.get(id)!.phase);

test("no other fork of the group is removed while originals wait, and recovery does not pass over them", once, async () => {
  const rig = await Rig.group(make);
  await rig.fork("older", "complete");
  await dies(rig, "one", "paused");
  await assert.rejects(rig.coordinator({ alive }).remove("older"), /originals may be paused; run parallax recover first/);
  assert.ok(phases(rig).every((p) => p === "paused"));
  // Whoever has the lock and is not the operation's owner is waited for, and if it does not end that is said.
  const unlock = new Store(rig.state).lock("shop", () => true), limits = { ...SMALL, recovery: 200 };
  const [waited] = await rig.coordinator({ alive, limits }).recover();
  assert.equal(waited?.outcome, "attention");
  const recovering = rig.coordinator({ alive, exclusive: true }).recover();
  await sleep(50);
  unlock();
  const [seen] = await recovering;
  assert.deepEqual([seen?.outcome, seen?.errors], ["attention", []]);
  assert.ok(phases(rig).every((p) => p === "running"));
  // What the dead process asked last may still arrive: until someone has taken note of that, nothing else of the group is begun.
  await assert.rejects(rig.coordinator({ alive }).remove("older"), /run parallax recover first, and then parallax acknowledge one/);
  assert.equal((await rig.coordinator({ alive }).acknowledge("one")).outcome, "rolled-back");
  assert.equal((await rig.coordinator({ alive }).remove("older")).outcome, "removed");
  assert.equal(show(await rig.check()), "");
});

test("an older operation that is opened again is not taken for the fork of its name", once, async () => {
  const rig = await Rig.group(make), { cluster } = rig;
  cluster.faults = [fault("lost-after", at("createNetwork"))];
  await rig.fork("one", "rolled-back", { adopt: true });
  const [older] = journals(rig.state);
  await dies(rig, "one", "paused");
  // As a recovery leaves it that found something of the older one in a listing that lagged, and died.
  const store = new Store(rig.state);
  await store.writeJournal({ ...older!, outcome: "running", owner: null });
  await assert.rejects(rig.coordinator({ alive }).remove("one"), /2 operations named one are not finished/);
  await assert.rejects(rig.coordinator({ alive }).status("one"), /run parallax recover first/);
  const [first, second] = await rig.coordinator({ alive }).recover();
  assert.notEqual(first?.operation, older!.id, "the one with paused originals goes first");
  assert.deepEqual([first?.outcome, first?.errors, second?.outcome], ["attention", [], "rolled-back"]);
  await rig.rest({ alive }, true);
  assert.ok(phases(rig).every((p) => p === "running"));
  assert.equal(show(await rig.check()), "");
});

test("a lock held by another process than the operation's owner is not taken for the owner's", once, async () => {
  const rig = await Rig.group(make), limits = { ...SMALL, recovery: 200 };
  await dies(rig, "one", "paused");
  const [j] = journals(rig.state), store = new Store(rig.state), unlock = store.lock("shop", alive);
  // The owner lives and works on another group; this lock is somebody else's, who does not know of the originals.
  await store.writeJournal({ ...j!, owner: { pid: 1, started: "then" } });
  const both: Setup["alive"] = (o) => o.pid === 1 || o.pid === process.pid;
  const [held] = await rig.coordinator({ alive: both, limits }).recover();
  assert.equal(held?.outcome, "attention");
  unlock();
  const [busy] = await rig.coordinator({ alive: both, limits }).recover();
  assert.deepEqual([busy?.outcome, busy?.actions.length], ["attention", 0]);
  assert.match(busy!.errors.join(), /process 1 works on one/);
  const [taken] = await rig.coordinator({ alive: (o) => alive(o) && o.pid !== 1 }).recover();
  assert.deepEqual([taken?.outcome, taken?.errors], ["attention", []]);
  await rig.rest({ alive: (o) => alive(o) && o.pid !== 1 }, true);
  assert.ok(phases(rig).every((p) => p === "running"));
  assert.equal(show(await rig.check()), "");
});

test("a lock that cannot be given back does not keep the originals of another group waiting", once, async () => {
  const rig = await Rig.group(make, { members: ["a", "b", "c", "d"] }), { ids } = rig.world;
  await rig.coordinator().removeGroup("shop");
  // Only the connections within a and b, and within c and d.
  const apart = rig.cluster.connections.filter((c: Any) => ["ab", "cd"].includes([c.a, c.b].sort().join("")));
  rig.cluster.connections.splice(0, Infinity, ...apart);
  for (const [group, members] of [["shop", ["a", "b"]], ["other", ["c", "d"]]] as const) {
    await rig.coordinator().createGroup(group, Object.fromEntries(members.map((m) => [m, ids[m]!])));
    const death = new Death(rig.state, {});
    void rig.coordinator({ cloud: death.wrap(rig.cluster), onJournal: (j) => {
      if (j.state === "paused") (death as Any).die();
      return death.onJournal(j);
    } }).fork({ group, name: group });
    rig.state = await death.dead;
  }
  const { lock } = Store.prototype;
  let failed = 0;
  Store.prototype.lock = function (...args) {
    const unlock = lock.apply(this, args);
    return () => { unlock(); if (++failed === 1) throw new Error("EIO"); };
  };
  try {
    const all = await rig.coordinator({ alive, exclusive: true }).recover();
    // On the operator's word each group's originals run again; of each fork the last requests of its dead process are not known; and between them the lock that stayed.
    assert.deepEqual(all.map((r) => [r.outcome, r.errors.length, r.doubts?.length ?? 0]), [["attention", 0, 1], ["attention", 1, 0], ["attention", 0, 1]]);
    assert.match(all[1]!.errors[0]!, /could not be given back/);
  } finally {
    Store.prototype.lock = lock;
  }
  assert.ok(phases(rig).every((p) => p === "running"));
});

test("two groups made at once cannot take the same machines", once, async () => {
  const rig = new Rig(make);
  const made = await Promise.allSettled(["a", "b", "c"].map((name) => rig.coordinator().createGroup(name, rig.world.ids)));
  assert.equal(made.filter((m) => m.status === "fulfilled").length, 1);
});

test("the adapter asks for a pause and a resume without the SDK's wait: one request, one answer", once, async () => {
  const asked: unknown[][] = [];
  const taken = (what: string) => async (...words: unknown[]) => { asked.push([what, ...words]); return { wanted: what === "pause" ? "paused" : "running" }; };
  const cloud = new VirtaxCloud({ machine: { pause: taken("pause"), resume: taken("resume") } } as unknown as Client);
  await cloud.pause("mch_1", { signal: AbortSignal.timeout(1000) });
  await cloud.resume("mch_1", { signal: AbortSignal.timeout(1000) });
  // No `wait`, and so no second thing to wait for behind the one request.
  assert.deepEqual(asked, [["pause", "mch_1"], ["resume", "mch_1"]]);
  // A call that is given up before it is begun was never sent: a clear no, not an unknown.
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(cloud.pause("mch_1", { signal: stop.signal }), (e: CloudError) => e.kind === "refused" && e.code === "not-sent");
  assert.equal(asked.length, 2);
});

test("a malformed key is refused without being shown", once, async () => {
  for (const apiKey of ["secret-part\nsecond", "secret-part second", "secret-part\u00e9"]) {
    await assert.rejects(virtaxCloud({ endpoint: "127.0.0.1", apiKey }), (e: Error) => !JSON.stringify([e.message, e.stack]).includes("secret-part") && /API key/.test(e.message));
  }
});
