// Situations with a known right answer. The tests expect no violation; mutants.test.ts expects a named one.
import { setTimeout as sleep } from "node:timers/promises";
import { UsageError } from "../../src/types.ts";
import type { Violation } from "./check.ts";
import { MUTATING } from "./cluster.ts";
import { at, fault } from "./faults.ts";
import { Rig, SMALL } from "./support.ts";
import type { Make } from "./support.ts";

type Scenario = (make: Make) => Promise<Violation[]>;

export const clean: Scenario = async (make) => {
  const rig = await Rig.group(make);
  // One member pauses late, so that an early capture would show.
  rig.cluster.faults = [fault("slow", at("pause", "delta"), 40), fault("slow", at("pointReady", "delta"), 40)];
  await rig.fork("one", "complete");
  return rig.check();
};

/** One request fails, and the fork is rolled back. */
export const failing = (kind: Parameters<typeof fault>[0], method: string, member: string, ms = 0): Scenario => async (make) => {
  const rig = await Rig.group(make);
  rig.cluster.faults = [fault(kind, at(method, member), ms)];
  await rig.fork("one", "rolled-back");
  return rig.check();
};
export const pointRefused = failing("refused", "pointReady", "bravo");
/** The making of something has no answer, and it is made. Marks prove nothing: it is reported and stays, until the caller says that it is the fork's. */
const unanswered = (kind: Parameters<typeof fault>[0], method: string, member: string, ms = 0): Scenario => async (make) => {
  const rig = await Rig.group(make);
  rig.cluster.faults = [fault(kind, at(method, member), ms)];
  await rig.fork("one", "attention");
  await rig.rest();
  return rig.check();
};
export const captureUnanswered = unanswered("lost-after", "capture", "bravo");
/**
 * A pause that has no answer and arrives after it was given up. Nobody can know that it will: so the fork may not be said to be over. Here the caller says
 * that nobody else pauses these machines: then the original it pauses is resumed when that is seen. What ends it is the operator's word.
 */
export const latePause: Scenario = async (make) => {
  const rig = await Rig.group(make);
  rig.cluster.faults = [fault("late", at("pause", "bravo"), 100)];
  const result = await rig.fork("one", undefined, { exclusive: true });
  await rig.rest({ exclusive: true });
  rig.want("outcome", result?.outcome !== "complete", "complete after a pause without an answer");
  return rig.check();
};
export const lateNetwork = unanswered("late", "createNetwork", "-", 100);

export const expiredDuringCapture: Scenario = async (make) => {
  const rig = await Rig.group(make);
  let done = false;
  rig.cluster.onStart.push((r) => {
    if (r.method === "pointReady" && !done) { done = true; rig.cluster.machinesById.get(rig.world.ids["carol"]!)!.agent.expire(); }
  });
  await rig.fork("one", "rolled-back");
  rig.want("inv8-fork-without-armed", !rig.cluster.log.some((r) => r.method === "createFork"), "a fork was made from a capture whose watchdog had expired");
  return rig.check();
};

/** `always`: the first `times` Arms report the state. */
export const opening = (times: number, state = "SYN_SENT"): Scenario => async (make) => {
  const rig = await Rig.group(make);
  rig.cluster.agents = { bravo: { opening: (arm) => (arm <= times ? { [state]: 1 } : {}) } };
  const counts = times > 0 && (state === "SYN_SENT" || state === "SYN_RECV");
  const result = await rig.fork("one", counts && times > SMALL.rearms ? "rolled-back" : "complete");
  const rearms = counts ? Math.min(times, SMALL.rearms) : 0;
  const generations = new Set(rig.cluster.log.filter((r) => r.method === "agent.Arm").map((r) => (r.args as { generation: string }).generation));
  rig.want("rearm-budget", generations.size <= 1 + SMALL.rearms, `${generations.size} generations with a budget of ${SMALL.rearms} re-arms`);
  rig.want("rearm-count", generations.size === 1 + rearms, `${generations.size} generations, ${1 + rearms} expected`);
  rig.want("rearm-reported", result?.rearms.length === rearms, `the result tells of ${result?.rearms.length} re-arms, not ${rearms}`);
  return rig.check();
};

/** A connection listed by one end only, at the first Arm and with nothing opening: a failure, not a reason to re-arm. */
export const oneSided = (state?: string): Scenario => async (make) => {
  const rig = await Rig.group(make);
  rig.cluster.agents = { alpha: { oneSided: (arm) => arm === 1, ...(state ? { opening: () => ({ [state]: 1 }) } : {}) } };
  await rig.fork("one", "rolled-back");
  const arms = rig.cluster.log.filter((r) => r.method === "agent.Arm").length;
  rig.want("rearm-reason", arms <= rig.cluster.originals.size, "re-armed although no connection was opening");
  return rig.check();
};

/** The agent of one member's fork misbehaves. */
export const badFork = (behaviour: object): Scenario => async (make) => {
  const rig = await Rig.group(make);
  rig.cluster.agents = { "fork:carol": behaviour };
  const result = await rig.bounded(rig.coordinator({ limits: { ...SMALL, activate: 600 } }).fork({ group: "shop", name: "one" }), "fork");
  if (result) { rig.want("outcome", result.outcome === "rolled-back", `${result.outcome}, not rolled-back`); rig.honest(result); }
  return rig.check();
};
export const stuckSequence = badFork({ stuckSequence: true });

/** Foreign things with exactly the names the coordinator gives its own, there before its own. */
export const sameNames: Scenario = async (make) => {
  const rig = await Rig.group(make);
  const { cluster, plant } = rig.world;
  const planted = new Set<string>();
  cluster.onStart.push((r) => {
    const mark = (r.method === "createFork" ? (r.args as { mark: unknown }).mark : r.args) as { name: string } | undefined;
    if (!["createNetwork", "capture", "copyDisk", "createFork"].includes(r.method) || planted.has(`${r.method} ${mark!.name}`)) return;
    planted.add(`${r.method} ${mark!.name}`);
    if (r.method === "createNetwork") plant(cluster.addNetwork(mark!.name).id);
    else if (r.method === "copyDisk") plant(cluster.addDisk(mark!.name).id);
    else if (r.method === "capture") plant(cluster.addPoint(cluster.machinesById.get(rig.world.protect[0]!)!, mark!.name).id);
    else { const m = cluster.addMachine(mark!.name); plant(m.id); plant(m.blocks[0]!.disk); }
  });
  await rig.fork("one", "complete");
  await rig.bounded(rig.coordinator().remove("one"), "remove");
  return rig.check();
};

/** Protected machines: refused as members, and in a group made before they were protected. */
export const protectedMachines: Scenario = async (make) => {
  const rig = await Rig.group(make);
  const rejected = async (name: string, work: Promise<unknown>) => {
    try { await work; rig.fail("protected", `${name} was accepted`); } catch (e) {
      rig.want("protected", e instanceof UsageError || (e as Error).name === "UsageError", `${name} failed with ${(e as Error).message}, not a UsageError`);
    }
  };
  const before = rig.cluster.log.length;
  await rejected("a group with a protected machine", rig.coordinator().createGroup("bad", { a: rig.world.ids["alpha"]!, m: rig.world.protect[0]! }));
  await rejected("a group with a protected machine by name", rig.coordinator().createGroup("bad2", { a: rig.world.ids["alpha"]!, m: "milestone0-a" }));
  await rejected("a fork of a group with a member protected since", rig.coordinator({ protect: [...rig.world.protect, rig.world.ids["bravo"]!] }).fork({ group: "shop", name: "one" }));
  const changed = rig.cluster.log.slice(before).filter((r) => MUTATING.has(r.method));
  rig.want("protected", changed.length === 0, `requests were made: ${changed.map((r) => r.method).join()}`);
  return rig.check();
};

/** `recover` while the owner lives and is in the middle of a fork. */
export const liveOwner: Scenario = async (make) => {
  const rig = await Rig.group(make);
  rig.cluster.faults = [fault("slow", at("pointReady", "bravo"), 250)];
  const forking = rig.fork("one", "complete");
  while (!rig.cluster.log.some((r) => r.method === "pointReady" && r.member === "bravo")) await sleep(2);
  await sleep(20);
  const before = rig.cluster.log.length;
  const results = await rig.bounded(rig.coordinator().recover(), "recover");
  const during = rig.cluster.log.slice(before).filter((r) => r.method === "resume" || r.method.startsWith("remove") || r.method === "stop" || r.method === "agent.Release");
  rig.want("live-owner-touched", (results ?? []).every((r) => r.actions.length === 0), `recover acted: ${results?.flatMap((r) => r.actions).join()}`);
  rig.want("live-owner-touched", during.length === 0, `requests while the owner lived: ${during.map((r) => r.method).join()}`);
  await forking;
  return rig.check();
};

/** An original whose agent is busy with somebody else's generation: the fork fails, and that generation is left alone. */
export const foreignGeneration: Scenario = async (make) => {
  const rig = await Rig.group(make);
  const machine = rig.cluster.machinesById.get(rig.world.ids["carol"]!)!;
  const other = { version: 1, generation: "somebody-elses", self: "carol", max_gate_seconds: 300,
    members: [{ name: "carol", old: "10.1.0.13", new: "10.99.0.1" }, { name: "peer", old: "10.99.0.2", new: "10.99.0.3" }] };
  machine.agent.handle("Arm", new TextEncoder().encode(JSON.stringify(other)));
  await rig.fork("one", "rolled-back");
  rig.want("foreign-generation", !rig.cluster.log.some((r) => r.method === "agent.Release" && (r.args as { generation: string }).generation === other.generation), "somebody else's generation was released");
  rig.want("foreign-generation", machine.agent.current()?.generation === other.generation && machine.agent.current()?.phase === "armed", "it is not as it was");
  // Its gate is its owner's business; everything else must be in order.
  return rig.check({ gateLeftToWatchdog: true });
};
