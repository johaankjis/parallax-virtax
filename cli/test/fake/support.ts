// What every test starts with: a world, a state directory, the coordinator under test and the check.
import { AsyncLocalStorage } from "node:async_hooks";
import fs, { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import type { Cloud, Coordinator, ForkResult, Limits, Setup } from "../../src/types.ts";
import { check, journals, watchJournal } from "./check.ts";
import type { Expect, Violation } from "./check.ts";
import { world } from "./world.ts";
import type { World } from "./world.ts";

export type Make = (setup: Setup) => Coordinator;

export const SMALL: Limits = {
  request: 500, armed: 2000, armToPause: 3000, held: 3000, create: 3000, activate: 3000,
  recovery: 3000, settle: 150, poll: 3, watchdog: 60, rearms: 2,
};

/** How often the code under test asked for a sync. */
export const syncs = { count: 0 };

// A sync takes some 20 ms on this disk and a sweep needs tens of thousands. A death here is simulated within the process, so nothing
// a test can see depends on it: the calls are counted and not made. PARALLAX_TEST_FSYNC=1 makes them.
async function skipSyncs(): Promise<void> {
  if (process.env["PARALLAX_TEST_FSYNC"]) return;
  const count = () => { syncs.count++; };
  const late = (_fd: number, done: (error: null) => void) => { count(); process.nextTick(done, null); };
  Object.assign(fs, { fsyncSync: count, fdatasyncSync: count, fsync: late, fdatasync: late });
  const handle = await open(new URL(import.meta.url));
  const prototype = Object.getPrototypeOf(handle) as { sync(): Promise<void>; datasync(): Promise<void> };
  await handle.close();
  prototype.sync = prototype.datasync = async () => { count(); };
  syncBuiltinESMExports();
}

/** The coordinator under test: PARALLAX_COORDINATOR, a module path, or the real one. */
export async function load(): Promise<Make> {
  await skipSyncs();
  const path = process.env["PARALLAX_COORDINATOR"];
  const url = path ? pathToFileURL(resolve(path)).href : new URL("../../src/coordinator.ts", import.meta.url).href;
  return (await import(url) as { coordinator: Make }).coordinator;
}

// On disk: /dev/shm is small and others live there. Each case of a sweep removes its own as it ends.
// Made when first needed: the child that wire.test.ts kills must leave nothing behind.
let base: string | undefined;
const remove = (path: string) => rmSync(path, { recursive: true, force: true });
const clear = () => { if (base) remove(base); };
process.on("exit", clear);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { clear(); process.kill(process.pid, signal); });
const scope = new AsyncLocalStorage<string[]>();
export const directory = () => {
  base ??= mkdtempSync(join(tmpdir(), `parallax-test-${process.pid}-`));
  const made = mkdtempSync(join(base, "s-"));
  scope.getStore()?.push(made);
  return made;
};

export class Rig {
  readonly world: World;
  readonly make: Make;
  state = join(directory(), "state");
  readonly violations: Violation[] = [];

  constructor(make: Make, options: Parameters<typeof world>[0] = {}) {
    this.make = make;
    this.world = world(options);
    watchJournal(this.world, () => this.state, this.violations);
  }
  get cluster() { return this.world.cluster; }

  coordinator(extra: Partial<Setup> = {}): Coordinator {
    const cloud = extra.cloud ?? this.cluster;
    return this.make({ state: this.state, protect: this.world.protect, ...extra, cloud: extra.exclusive || extra.adopt ? worded(cloud, extra) : cloud, limits: { ...SMALL, ...extra.limits } });
  }
  /** A rig with its group "shop" made. */
  static async group(make: Make, options: Parameters<typeof world>[0] = {}): Promise<Rig> {
    const rig = new Rig(make, options);
    await rig.coordinator().createGroup("shop", rig.world.ids);
    return rig;
  }

  fail(name: string, detail: string): void { this.violations.push({ check: name, detail }); }
  want(name: string, ok: boolean, detail: string): void { if (!ok) this.fail(name, detail); }

  /** The operation, or a violation if it never ends. */
  async bounded<T>(work: Promise<T>, what: string, ms = 30_000): Promise<T | undefined> {
    const timer = new AbortController();
    try {
      return await Promise.race([work, sleep(ms, undefined, { signal: timer.signal }).then(() => { this.fail("hung", what); return undefined; })]);
    } catch (error) {
      this.fail("threw", `${what}: ${(error as Error).stack}`);
      return undefined;
    } finally {
      timer.abort();
    }
  }

  /** What a result says of what is left must be so. */
  honest(result: ForkResult): void {
    // Something asked for and never answered may stay listed after a rollback; nothing with a known ID may.
    if (result.outcome === "rolled-back") this.want("left-honest", result.left.every((l) => l.id === null), `rolled back with ${JSON.stringify(result.left)} left`);
    if (result.outcome !== "attention") return;
    this.want("left-honest", result.errors.length + (result.doubts?.length ?? 0) > 0, "attention without a reason");
    const tag = `parallax-${result.operation}`;
    for (const item of this.cluster.items(tag)) {
      if (this.world.untouched.has(item.id) || (item.kind === "disk" && this.cluster.disks.get(item.id)?.frozen)) continue;
      const named = result.left.some((l) => l.id === item.id || (l.kind === item.kind && l.key === item.labels["parallax-key"]));
      this.want("left-honest", named, `${item.kind} ${item.name} exists and is not in left`);
    }
  }

  /** A complete fork is up: a running machine per member with an active agent. */
  up(result: ForkResult): void {
    this.want("complete-inactive", result.members.length === this.cluster.originals.size, "members missing");
    for (const member of result.members) {
      const m = this.cluster.machinesById.get(member.fork);
      this.want("complete-inactive", m?.phase === "running" && m.agent.current()?.phase === "active", `${member.name}'s fork is not up`);
    }
  }

  /** A fork by a fresh coordinator, with the outcome wanted of it. */
  async fork(name: string, wanted?: ForkResult["outcome"], extra: Partial<Setup> = {}, cancel?: AbortSignal): Promise<ForkResult | undefined> {
    const result = await this.bounded(this.coordinator(extra).fork({ group: "shop", name }, cancel), `fork ${name}`);
    if (!result) return;
    if (wanted) this.want("outcome", result.outcome === wanted, `${result.outcome}, not ${wanted}: ${result.errors.join("; ")}`);
    this.honest(result);
    if (result.outcome === "complete") this.up(result);
    return result;
  }

  /** Requests that must not arrive unnoticed, and whose caller got neither a yes nor a no. */
  unanswered(): string[] {
    const claims = new Set(["pause", "resume", "agent.Arm", "createNetwork", "capture", "copyDisk", "createFork"]);
    return this.cluster.log.filter((r) => claims.has(r.method) && !r.ok && !r.no).map((r) => `${r.method} ${r.member}`);
  }

  /**
   * Brings what is unfinished to rest as an operator would: recover; let everything that is still on its way arrive; recover again; say that nobody else
   * pauses these machines, or that what has a fork's marks is that fork's, if something was left for want of that; and take note of what cannot be known, which nothing else can end. Answers what
   * was acknowledged. Nobody may ask for that without a reason: unless a process died (`taken`), so that its last requests are not known, the cluster must
   * have seen a request of the kind whose caller got no answer.
   */
  async rest(extra: Partial<Setup> = {}, taken = false): Promise<string[]> {
    const open = () => journals(this.state).some((j) => j.outcome === "attention" || j.outcome === "running");
    const unmade = () => journals(this.state).some((j) => j.owned.some((o) => o.state === "asked"));
    if (open() || unmade()) await this.bounded(this.coordinator(extra).recover(), "recover");
    await this.cluster.quiesce();
    if (open() || unmade()) await this.bounded(this.coordinator(extra).recover(), "recover again");
    return this.noted(extra, taken);
  }

  /** The last step of `rest` alone: takes note, for every operation that is not at rest, of what has no answer. */
  async noted(extra: Partial<Setup> = {}, taken = false): Promise<string[]> {
    const acknowledged: string[] = [];
    // In these tests nobody else pauses anything or copies marks, unless a test says so and does this part itself.
    const words = { ...(journals(this.state).some((j) => j.doubts?.some((d) => NOT_RESUMED.test(d))) ? { exclusive: true } : {}), ...(journals(this.state).some((j) => j.errors.some((e) => NOT_ADOPTED.test(e))) ? { adopt: true } : {}) };
    if (Object.keys(words).length > 0) await this.bounded(this.coordinator({ ...extra, ...words }).recover(), "recover on the operator's word");
    for (const j of journals(this.state).filter((x) => x.outcome === "attention" || x.outcome === "running")) {
      const result = await this.bounded(this.coordinator(extra).acknowledge(j.fork), `acknowledge ${j.fork}`);
      acknowledged.push(...(result?.actions ?? []).filter((a) => a.startsWith("acknowledged: ")));
      this.want("acknowledge", result?.outcome !== "attention" || result.errors.length > 0, `${j.fork} is still at attention with nothing wrong: ${JSON.stringify(result)}`);
    }
    if (acknowledged.length > 0 && !taken) this.want("doubt-unwarranted", this.unanswered().length > 0, `every request had its answer, and yet: ${acknowledged.join("; ")}`);
    return acknowledged;
  }

  async check(expect: Expect = {}): Promise<Violation[]> {
    await this.cluster.quiesce();
    return [...this.violations, ...check(this.world, this.state, expect)];
  }
}

/** The doubt about an original that is paused, and whose pause the operation has no claim to. */
export const leftPaused = (name: string, id: string, how = "paused") =>
  `original ${name} (${id}) is ${how}, and this run of parallax has no claim to that pause: only the run that asked for a pause and had its answer may end it, and once: it is not resumed`;
/** The error about a thing that has an operation's marks and that no answer named. */
export const NOT_ADOPTED = /has its marks, and no answer says that this operation made it/;
export const NOT_RESUMED = /^original \S+ \(\S+\) is .*: it is not resumed$/;

/** The same cluster for a coordinator whose caller has given a word: what is asked on it is marked so. */
function worded(cloud: Cloud, { exclusive, adopt }: Partial<Setup>): Cloud {
  return new Proxy(cloud, { get(target, name) {
    const value = Reflect.get(target, name) as unknown;
    const word = name === "resume" && exclusive ? { exclusive } : adopt && ["stop", "removeMachine", "removeDisk", "removePoint", "removeNetwork"].includes(String(name)) ? { adopt } : undefined;
    if (word) return (id: string, call: object) => (value as (id: string, call: object) => unknown).call(target, id, Object.assign({}, word, call));
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

export const show = (violations: readonly Violation[]) => violations.map((v) => `[${v.check}] ${v.detail}`).join("\n");

/** Which cases of each sweep this process runs: PARALLAX_PART=i/n takes every nth, from the ith. */
export const [PART, PARTS] = (process.env["PARALLAX_PART"] ?? "0/1").split("/").map(Number) as [number, number];
/** For tests that are not sweeps: among shards, only the first runs them. */
export const once = { skip: PART !== 0 };

/** The shards of a sweep must divide one list, but each records its own clean run: the first to publish its list wins. */
export function shared<T>(name: string, cases: readonly T[]): readonly T[] {
  const directory = process.env["PARALLAX_CASES"];
  if (!directory) return cases;
  const path = join(directory, `${name.replaceAll(" ", "-")}.json`);
  const draft = `${path}.${process.pid}`;
  writeFileSync(draft, JSON.stringify(cases));
  try { linkSync(draft, path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  rmSync(draft);
  return JSON.parse(readFileSync(path, "utf8")) as T[];
}

/** Runs this shard's cases side by side. Says how many there are, and what failed, a line per case. */
export async function sweep<T>(name: string, every: readonly T[], label: (c: T) => string, run: (c: T) => Promise<readonly Violation[]>) {
  if (!(PARTS >= 1 && PART >= 0 && PART < PARTS)) throw new Error(`PARALLAX_PART=${process.env["PARALLAX_PART"]}`);
  const all = shared(name, every);
  const cases = all.filter((_, n) => n % PARTS === PART);
  const failed: string[] = [];
  // A process that stands still, for want of a processor or of a disk, uses up the time limits of whatever runs in it: the limits here are a few seconds, and
  // go by the clock. It is said with a failure, so that the two can be told apart, and never changes one.
  const stalls: { at: number; ms: number }[] = [];
  let beat = performance.now();
  const heart = setInterval(() => {
    const now = performance.now();
    if (now - beat > 250) stalls.push({ at: now, ms: Math.round(now - beat) });
    beat = now;
  }, 20);
  const stood = (from: number) => {
    const ms = Math.max(0, ...stalls.filter((stall) => stall.at >= from).map((stall) => stall.ms));
    return ms > 0 ? ` (this process stood still for ${ms} ms during the case)` : "";
  };
  let next = 0;
  await Promise.all(Array.from({ length: Number(process.env["PARALLAX_TEST_WIDTH"] ?? 8) }, async () => {
    while (next < cases.length) {
      const c = cases[next++]!;
      const made: string[] = [], from = performance.now();
      try {
        const violations = await scope.run(made, () => run(c));
        if (violations.length) failed.push(`${label(c)}: ${violations.slice(0, 3).map((v) => `[${v.check}] ${v.detail.slice(0, 300)}`).join(" | ")}${stood(from)}`);
      } catch (error) {
        failed.push(`${label(c)}: ${(error as Error).stack}${stood(from)}`);
      } finally {
        made.forEach(remove);
      }
    }
  })).finally(() => clearInterval(heart));
  // run.ts adds these up.
  console.log(`SWEEP ${JSON.stringify({ name, part: PART, parts: PARTS, total: all.length, ran: cases.length, failed: failed.length, stood: Math.max(0, ...stalls.map((stall) => stall.ms)) })}`);
  return { total: all.length, ran: cases.length, failed };
}
export const report = (failed: readonly string[]) => `${failed.length} cases failed\n${failed.slice(0, 25).join("\n")}`;
