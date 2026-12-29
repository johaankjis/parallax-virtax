// The real SDK over real gRPC against its fake control plane: the adapter, a whole fork, and a coordinator killed mid-way.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once as happened } from "node:events";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { CloudError } from "../../src/types.ts";
import type { Cloud } from "../../src/types.ts";
import { journals } from "../fake/check.ts";
import { directory, load, NOT_RESUMED, once, SMALL } from "../fake/support.ts";
import { loadCloud, missingCloud } from "../fake/wire-load.ts";
import { access, wireFake } from "../fake/wire.ts";

const make = await load();
const skip = once.skip || missingCloud();
if (typeof skip === "string") console.log(`wire test skipped: ${skip}`);

let wire: Awaited<ReturnType<typeof wireFake>>;
let cloud: Cloud;
let ids: Record<string, string>;
before(async () => {
  if (skip) return;
  wire = await wireFake();
  ids = await wire.originals();
  cloud = await (await loadCloud())(access);
});
after(async () => {
  await cloud?.close();
  await wire?.close();
});

const call = (ms = 2000) => ({ signal: AbortSignal.timeout(ms) });
const status = (generation?: string) => new TextEncoder().encode(JSON.stringify(generation ? { generation } : {}));
const STATUS = "/parallax.agent.v1.Agent/Status";
const fails = (kinds: string[], code?: string) => (error: unknown) => {
  assert.ok(error instanceof CloudError, `not a CloudError: ${(error as Error).stack}`);
  assert.ok(kinds.includes(error.kind), `${error.kind} ${error.code}, expected ${kinds.join(" or ")}`);
  if (code) assert.equal(error.code, code);
  return true;
};

test("the adapter: views, marks, forks, failures and aborts", { skip }, async () => {
  const before = wire.count();
  assert.equal(typeof (await cloud.version(call())).build, "string");
  assert.equal(typeof await cloud.memoryInUse(call()), "number");
  const alpha = await cloud.machine(ids["alpha"]!, call());
  assert.equal(alpha.phase, "running");
  assert.equal(alpha.wanted, "running");
  assert.deepEqual(alpha.services, ["parallax-agent"]);
  assert.deepEqual(alpha.blocks.map((b) => [b.name, b.boot, b.mountAt]).sort(), [["boot", true, undefined], ["data", false, "/data"]]);
  assert.deepEqual(alpha.nets.map((n) => [n.ip, n.names, n.egress !== false]), [["10.1.0.11", ["alpha"], true]]);
  assert.equal((await cloud.machines(call())).length, 4);
  await assert.rejects(cloud.machine("mch_nothing", call()), fails(["missing"]));
  await assert.rejects(cloud.resume(ids["alpha"]!, call()), fails(["refused"], "wrong-phase"));

  const idle = JSON.parse(new TextDecoder().decode(await cloud.agent(ids["alpha"]!, STATUS, status(), call()))) as { worker: string };
  assert.equal(idle.worker, "idle");
  // A guest's NOT_FOUND carries no detail; whatever the adapter calls it, the cluster did answer.
  await assert.rejects(cloud.agent(ids["alpha"]!, STATUS, status("nope"), call()), fails(["missing", "refused"]));

  const mark = (key: string) => ({ name: `w-${key}`, tag: "parallax-op-00000000000000aa", key });
  const network = await cloud.createNetwork("10.77.0.0/24", mark("network"), call());
  await assert.rejects(cloud.createNetwork("10.77.0.0/24", mark("network-2"), call()), fails(["refused"], "range-taken"));
  assert.ok((await cloud.networks(call())).some((n) => n.id === network && n.range === "10.77.0.0/24"));
  await cloud.pause(ids["alpha"]!, call());
  await assert.rejects(cloud.agent(ids["alpha"]!, STATUS, status(), call(200)), fails(["unknown"]), "a paused guest does not answer");
  const point = await cloud.capture(ids["alpha"]!, mark("point-alpha"), call());
  assert.equal(point.ready, false);
  assert.equal(point.of, ids["alpha"]);
  assert.equal((await cloud.pointReady(point.id, call())).ready, true);
  await cloud.resume(ids["alpha"]!, call());
  const boot = await cloud.copyDisk(point.disks["boot"]!, mark("disk-alpha-boot"), call());
  const data = await cloud.copyDisk(point.disks["data"]!, mark("disk-alpha-data"), call());
  await cloud.diskReady(boot, call());
  await cloud.diskReady(data, call());
  const fork = await cloud.createFork(await cloud.prepareFork({
    point: point.id, bootDisk: boot, blocks: [{ name: "data", disk: data, mountAt: "/data" }],
    nets: [{ name: "eth0", network, ip: "10.77.0.10", names: ["alpha"], egress: false }],
  }, call()), mark("machine-alpha"), call());
  await cloud.running(fork, call());
  const made = await cloud.machine(fork, call());
  assert.deepEqual(made.nets.map((n) => [n.network, n.ip, n.egress]), [[network, "10.77.0.10", false]]);
  assert.deepEqual(made.blocks.map((b) => [b.name, b.disk]).sort(), [["boot", boot], ["data", data]]);
  const owned = (await cloud.list(call(), mark("x").tag)).filter((i) => i.labels["parallax-key"]);
  assert.deepEqual(owned.map((i) => `${i.kind} ${i.labels["parallax-key"]}`).sort(),
    ["disk disk-alpha-boot", "disk disk-alpha-data", "machine machine-alpha", "network network", "point point-alpha"]);
  for (const item of owned) assert.match(item.labels["parallax-operation"]!, /op-00000000000000aa$/);

  await assert.rejects(cloud.removeNetwork(network, call()), fails(["refused"]));
  await assert.rejects(cloud.removeMachine(fork, call()), fails(["refused"], "wrong-phase"));
  await cloud.stop(fork, call());
  await cloud.stop(fork, call());
  await cloud.removeMachine(fork, call());
  await assert.rejects(cloud.removeMachine(fork, call()), fails(["missing"]));
  await cloud.removeDisk(boot, call());
  await cloud.removeDisk(data, call());
  await cloud.removePoint(point.id, call());
  await cloud.removeNetwork(network, call());
  assert.deepEqual(wire.count(), before);
});

const running = () => Object.values(ids).map((id) => wire.phase(id));

test("a whole fork and its removal through the coordinator", { skip }, async () => {
  const before = wire.count();
  const state = join(directory(), "state");
  const coordinator = make({ cloud, state, limits: SMALL });
  await coordinator.createGroup("shop", ids);
  const result = await coordinator.fork({ group: "shop", name: "one" });
  assert.equal(result.outcome, "complete", result.errors.join("; "));
  assert.deepEqual(running(), running().map(() => "PHASE_RUNNING"));
  for (const member of result.members) {
    const fork = await cloud.machine(member.fork, call());
    assert.deepEqual(fork.nets.map((n) => [n.ip, n.egress]), [[member.new, false]]);
  }
  assert.equal((await coordinator.remove("one")).outcome, "removed");
  assert.deepEqual(wire.count(), before);
});

test("a coordinator killed while the originals are paused, then recovered", { skip }, async () => {
  const before = wire.count();
  const state = join(directory(), "state");
  await make({ cloud, state, limits: SMALL }).createGroup("shop", ids);
  const child = spawn(process.execPath, [join(import.meta.dirname, "../fake/child.ts"), state, access.endpoint], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stderr.on("data", (d) => { output += d; });
  const ended = happened(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  try {
    await Promise.race([happened(child.stdout, "data"), ended.then(() => assert.fail(`the fork ended: ${output}`))]);
    assert.deepEqual(running(), running().map(() => "PHASE_PAUSED"));
  } finally {
    child.kill("SIGKILL");
    await ended;
    clearTimeout(timer);
  }
  assert.equal(journals(state)[0]?.outcome, "running");
  const results = await make({ cloud, state, limits: SMALL }).recover();
  // What it made is gone. Its originals stay paused and are reported: the pauses were the killed process's. What that asked last nobody knows, and no recovery says it does.
  assert.deepEqual([results[0]?.outcome, results[0]?.errors], ["attention", []], JSON.stringify(results));
  assert.equal(results[0]?.doubts?.[0], "a pause or a resume of the originals: the process that asked for them did not record that every one had its answer");
  assert.equal(results[0]?.doubts?.filter((d) => NOT_RESUMED.test(d)).length, Object.keys(ids).length);
  assert.deepEqual(running(), running().map(() => "PHASE_PAUSED"));
  assert.deepEqual(wire.count(), before);
  const [worded] = await make({ cloud, state, limits: SMALL, exclusive: true }).recover();
  assert.deepEqual([worded?.outcome, worded?.errors], ["attention", []], JSON.stringify(worded));
  assert.deepEqual(running(), running().map(() => "PHASE_RUNNING"));
  for (const id of Object.values(ids)) assert.notEqual(wire.guests.get(id)!.agent.current()?.gate, true, "no gate held");
  assert.deepEqual(wire.count(), before);
  const again = await make({ cloud, state, limits: SMALL }).recover();
  assert.deepEqual([again[0]?.outcome, again.flatMap((x) => x.actions)], ["attention", []]);
  await assert.rejects(make({ cloud, state, limits: SMALL }).fork({ group: "shop", name: "two" }), /was not finished; run parallax recover first, and then parallax acknowledge one/);
  assert.equal((await make({ cloud, state, limits: SMALL }).acknowledge("one")).outcome, "rolled-back");
  assert.deepEqual(await make({ cloud, state, limits: SMALL }).recover(), []);
  assert.deepEqual(running(), running().map(() => "PHASE_RUNNING"));
});
