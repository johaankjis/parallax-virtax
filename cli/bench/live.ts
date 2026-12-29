#!/usr/bin/env node
/**
 * Bounded live sessions of Phase 2B.3: the four-machine PostgreSQL group, forked again and again through the coordinator.
 *
 *   live.ts gate                  read-only checks; changes nothing
 *   live.ts run A|B COMMIT        A: 3 forks, ends at the first failure. B: until 20 in a row, at most 40
 *   live.ts clean DIRECTORY       after a killed run: puts the originals right, then removes what the run made
 *   live.ts clean DIRECTORY --adopt   the same, on your word that whatever has the marks of this session, and is named in no answer, was made by it
 *
 * Needs the tunnel on 127.0.0.1:7400. It makes four machines of its own and never touches those of Milestone 0, the registered
 * service or the cluster. Exit: 0 goal met and everything removed, 1 not met and everything removed, 2 something is left to look at.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { Client, DiskId, Machine, MachineId, NetworkId } from "virtax";
import * as agents from "../src/agent.ts";
import { VirtaxCloud, marked, translated, virtaxCloud } from "../src/cloud.ts";
import { POOL, coordinator, guarded } from "../src/coordinator.ts";
import { Operation } from "../src/operation.ts";
import { sleep, text, within } from "../src/scope.ts";
import { Store, lives, me, mine, replace } from "../src/store.ts";
import { LIMITS, STATES, type Coordinator, type Group, type Item, type Journal, type Limits, type RecoverResult } from "../src/types.ts";
import { createCloudPostgresHooks, postgresJudge } from "../../demo/postgres/check.ts";
import { setupPostgresCluster } from "../../demo/postgres/setup.ts";
import { MEMBERS, cloudExec, type MemberName, type PgClusterSpec } from "../../demo/postgres/types.ts";
import { startWorkload } from "../../demo/postgres/workload.ts";
import { renderReportFromFile } from "../../bench/report.ts";
import { attemptOf, filesProblems, readAttemptsFile, recheck, recordLost, runReliability, writeSummary, type AttemptRecord, type ReliabilityChecks } from "../../bench/reliability.ts";

const GIB = 1024 ** 3, MINUTE = 60_000;
const ROOT = resolve(import.meta.dirname, "../..");
const EVIDENCE = process.env["PARALLAX_EVIDENCE"] || join(homedir(), "parallax-evidence");

/** The index of `postgres:17` (17.12) on 2026-12-25. */
export const POSTGRES = "docker.io/library/postgres@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57";

export interface Expected {
  readonly build: string;
  readonly service: { readonly name: string; readonly image: string; readonly command: readonly string[]; readonly hooks: readonly string[] };
  /** Everything there may be before a session: that of Milestone 0. */
  readonly inventory: readonly string[];
}

export const EXPECTED: Expected = {
  build: "f4b34be023851dd2", // Virtax 0.1.19
  service: {
    name: "parallax-agent", image: "127.0.0.1:5000/parallax/agent@sha256:e799656bf5cbfd5bd56b71324e6e35daf53db6c101d2e224bf62e102f8b303ef",
    command: ["/bin/parallax-agent", "service", "/run/parallax-agent"], hooks: ["after-start-from-point"],
  },
  inventory: [
    "disk:dsk_00000000000000000003", "disk:dsk_00000000000000000004", "disk:dsk_00000000000000000005",
    "machine:mch_00000000000000000001", "machine:mch_00000000000000000002", "network:net_00000000000000000006", "point:pnt_00000000000000000007",
  ],
};

/** Manifests of the accepted live runs. */
const ACCEPTED: Readonly<Record<string, string>> = {
  "phase2b1-live-20261225T043035Z": "333fb9638d9e551d064e5d40a9fe49663f80c3fb4ad9f0828cba90ae4b85158b",
  "phase2b2-live-20261225T225107Z": "e28bf3f231328f9441a36c20a2b17ec0db1178d96df218a8390bf483aef41fff",
};

export interface Session {
  readonly name: string;
  readonly required: number;
  readonly maxAttempts: number;
  readonly stopOnFirstFailure: boolean;
  /** Milliseconds: for making and setting up the group, and after which no new attempt begins. */
  readonly setup: number;
  readonly attempts: number;
}

export const SESSIONS: Readonly<Record<string, Session>> = {
  A: { name: "A", required: 3, maxAttempts: 3, stopOnFirstFailure: true, setup: 8 * MINUTE, attempts: 8 * MINUTE },
  B: { name: "B", required: 20, maxAttempts: 40, stopOnFirstFailure: false, setup: 8 * MINUTE, attempts: 40 * MINUTE },
};

export interface Parts {
  readonly cloud: VirtaxCloud;
  readonly directory: string;
  readonly expected: Expected;
  readonly session: Session;
  /** Puts the application on the four machines, and says how a fork is judged. */
  readonly prepare: (cloud: VirtaxCloud, machines: Readonly<Record<MemberName, string>>, stop: AbortSignal) => Promise<ReliabilityChecks>;
  readonly say: (line: string) => void;
  readonly cancel: AbortSignal;
  /** For tests. */
  readonly limits?: Partial<Limits>;
  readonly pool?: string;
  readonly simulated?: boolean;
}

const save = (directory: string, name: string, value: unknown) => writeFileSync(join(directory, name), JSON.stringify(value, null, 1) + "\n", { mode: 0o600 });
const load = <T>(directory: string, name: string): T => JSON.parse(readFileSync(join(directory, name), "utf8")) as T;
const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const keyed = (items: readonly Item[]): string[] => items.map((i) => `${i.kind}:${i.id}`).sort();
const always: readonly AbortSignal[] = [];
const ids = (expected: Expected) => expected.inventory.map((i) => i.slice(i.indexOf(":") + 1));
type Where = Pick<Parts, "cloud" | "directory" | "expected" | "say" | "limits" | "pool"> & { readonly adopt?: boolean };

/**
 * What the session makes for itself is made and removed as a fork's things are: written down before it is asked for, with marks of its own, and removed only
 * if it is that. There is one such operation in a session's directory. `begin`: makes it; otherwise it has to be there, and to be a session's in every part.
 */
function sessionOf({ cloud, directory, expected, limits, adopt }: Where, begin = false): Operation {
  if (!begin) checked(directory);
  const store = new Store(join(directory, "session")), found = store.journals(), id = `op-${randomBytes(8).toString("hex")}`;
  if (found.length !== (begin ? 0 : 1)) throw new Error(`${directory} has ${found.length} sessions in it, not ${begin ? "none" : "one"}`);
  const journal = found[0] ?? {
    version: 1, id, tag: `parallax-${id}`, group: { version: 1, name: "session", network: "", members: [] }, fork: "live", startedAt: new Date().toISOString(), owner: me(), state: "planned",
    outcome: "running", network: null, members: [], generations: [], pauseAsked: false, owned: [], errors: [], result: null,
  };
  return new Operation({ cloud: guarded(cloud, ids(expected)), state: store.root, ...(adopt ? { adopt } : {}) }, store, { ...LIMITS, ...limits }, new Set(ids(expected)), journal);
}
interface About { readonly version: 1; readonly tag: string; readonly session: Session; readonly simulated?: boolean }
const KEYS: Readonly<Record<string, string>> = { network: "network", ...Object.fromEntries(MEMBERS.flatMap((m) => [[`disk-${m}`, "disk"], [`machine-${m}`, "machine"]])) };
/** Throws unless the journal can only have been written by a session, and by this one: whatever it names may be removed. */
function sound(j: Journal, tag: unknown): void {
  const good = /^op-[0-9a-f]{16}$/.test(j.id) && j.tag === `parallax-${j.id}` && j.tag === tag && j.fork === "live" && j.group.name === "session" && j.group.members.length === 0 &&
    j.members.length === 0 && j.generations.length === 0 && !j.pauseAsked && j.network === null && j.owned.every((o) => Object.hasOwn(KEYS, o.key) && KEYS[o.key] === o.kind) &&
    new Set(j.owned.map((o) => o.key)).size === j.owned.length;
  if (!good) throw new Error("the journal in session/ is not that of this session; nothing was touched");
  if (j.owner && lives(j.owner) && !mine(j.owner)) throw new Error(`process ${j.owner.pid} still works on this session`);
}
/** Reads alone: throws unless the directory is that of a session, in every part. Before anything is made or locked in it. */
export function checked(directory: string): void {
  const about = load<Partial<About>>(directory, "session.json"), s = about.session, folder = join(directory, "session/operations");
  const whole = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n > 0;
  if (about.version !== 1 || !/^parallax-op-[0-9a-f]{16}$/.test(String(about.tag)) || typeof s?.name !== "string" || ![s.required, s.maxAttempts, s.setup, s.attempts].every(whole)) throw new Error("session.json is not that of a session; nothing was touched");
  const files = existsSync(folder) ? readdirSync(folder).filter((f) => !f.startsWith(".")) : [];
  if (files.length !== 1) throw new Error(`${directory} has ${files.length} sessions in it, not one; nothing was touched`);
  let good = false;
  const journal = load<Journal>(folder, files[0]!);
  try {
    good = journal.version === 1 && files[0] === `${journal.id}.json`;
    if (good) sound(journal, about.tag);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    good = false;
  }
  if (!good) throw new Error("the journal in session/ is not that of this session; nothing was touched");
}
/** One process at a time works in a session's directory. */
export const locked = (directory: string): (() => void) => new Store(join(directory, "session")).lock("session", lives);

/** What of a protected machine may not change. */
async function protectedMachines(client: Client, expected: Expected): Promise<unknown[]> {
  const kept = expected.inventory.filter((i) => i.startsWith("machine:")).map((i) => i.slice(8));
  return (await client.machine.list()).filter((m) => kept.includes(m.id)).sort((a, b) => a.id.localeCompare(b.id));
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));

/** Read-only. Throws at the first thing that is not as approved. */
export async function gate({ cloud, directory, expected, say }: Pick<Parts, "cloud" | "directory" | "expected" | "say">): Promise<void> {
  const { client } = cloud;
  const [version, nodes, service, inventory, milestone] = await within(30_000, always, (call) => Promise.all([
    client.cluster.version(), client.node.list({ kind: "worker" }), client.guestService.get(expected.service.name as never), cloud.list(call), protectedMachines(client, expected)]));
  save(directory, "before.json", { version, nodes, service, inventory, milestone });
  const worker = nodes[0], same = (a: readonly string[], b: readonly string[]) => JSON.stringify(a) === JSON.stringify(b);
  const checks: [string, boolean][] = [
    [`Virtax is build ${expected.build}`, version.build === expected.build && version.differing.length === 0],
    ["one worker, alive, serving, placing machines", nodes.length === 1 && worker?.health === "alive" && worker.membership === "serving" && worker.placement === "included"],
    ["10 GiB of its memory is unused", (worker?.memoryTotal ?? 0) - (worker?.memoryInUse ?? Infinity) >= 10 * GIB],
    ["42 GiB of the pool is free", (worker?.poolFree ?? 0) >= 42 * GIB],
    ["the registered service is the accepted one", service.image === expected.service.image && same(service.command, expected.service.command) && same(service.hooks, expected.service.hooks)],
    ["only what belongs to Milestone 0 is here", same(keyed(inventory), [...expected.inventory].sort())],
    ["its machines are all there, and run", (milestone as { id: string; phase: string }[]).map((m) => `machine:${m.id}`).join() === expected.inventory.filter((i) => i.startsWith("machine:")).sort().join() &&
      (milestone as { phase: string }[]).every((m) => m.phase === "running")],
  ];
  for (const [what, good] of checks) {
    say(`${good ? "ok  " : "FAIL"} ${what}`);
    if (!good) throw new Error(`gate: not so: ${what}`);
  }
}

/**
 * What the four machines run while nothing else does. Both parts are given: Virtax puts the image's own `Cmd` where the arguments are empty, also if they were
 * said to be empty (`filled` in cluster/src/apply.rs of 0.1.19), and `postgres:17` has `postgres` there. The machine stops when this command ends.
 */
export const STARTUP = { command: ["sleep"], args: ["infinity"] } as const;

/**
 * Whether a machine runs, as the cluster has it. Throws at once if what it runs is not what was asked for, or if it is off, or is to be: nothing puts that
 * right by itself. `ran`: it was seen running before, and has to be still. How its command ended is said if the cluster says it; it did not on 2026-12-27.
 */
function runs(name: string, m: Machine, ran: boolean): boolean {
  const asked = [...STARTUP.command, ...STARTUP.args], has = m.kind === "oci" ? [...m.command, ...m.args] : [];
  if (JSON.stringify(has) !== JSON.stringify(asked)) throw new Error(`${name} (${m.id}): it was to run ${JSON.stringify(asked)}, and the cluster has it run ${JSON.stringify(has)}`);
  if (m.wanted === "running" && (m.phase === "running" || !ran)) return m.phase === "running";
  const ended = m.kind === "oci" && m.ended ? `; its command ended with ${"code" in m.ended ? m.ended.code : m.ended.signal}` : "";
  throw new Error(`${name} (${m.id}): it does not run any more: it is ${m.phase}, wanted ${m.wanted}${ended}`);
}

/** Four machines of one image on a network of their own, without a way out. Nothing is asked for once `stop` has aborted, and nothing goes on after it throws. */
async function makeMachines({ cloud, directory, say }: Parts, op: Operation, stop: AbortSignal): Promise<Record<MemberName, string>> {
  const { client } = cloud, { request } = op.limits, stops = [stop, AbortSignal.timeout(6 * MINUTE)], until = performance.now() + 6 * MINUTE;
  const one = (key: string) => [{ key, about: {}, item: key }], own = (id: string) => id;
  const [network] = await op.make("network", one("network"), request, stops, (_, mark, call) => cloud.change(call, async () => (await client.network.create(marked(mark))).id as string), own);
  say("reading the PostgreSQL image");
  const [first] = await op.make("disk", one("disk-pg-1"), request, stops,
    (_, mark, call) => cloud.change(call, async () => (await client.disk.fromImage(POSTGRES, { ...marked(mark), architecture: "x86-64" })).id as string), own);
  const ready = (id: string) => op.read("disk ready", { id }, until, stops, (call) => cloud.diskReady(id, call));
  await ready(first!);
  const copies = await op.make("disk", MEMBERS.slice(1).map((name) => ({ key: `disk-${name}`, about: { member: name }, item: first! })), request, stops, (disk, mark, call) => cloud.copyDisk(disk, mark, call), own);
  await op.all(copies, stops, ready);
  const images = await op.all([first!, ...copies], stops, (id, s) => op.read("image", { id }, until, s, (call) => client.image.oci(id as DiskId, { signal: call.signal })));
  say("starting four machines");
  const { net } = client.machine.device;
  const made = await op.make("machine", MEMBERS.map((name, i) => ({ key: `machine-${name}`, about: { member: name }, item: { name, image: images[i]! } })), request, stops, ({ name, image }, mark, call) =>
    cloud.change(call, async () => (await client.machine.create({
      ...marked(mark), from: image, command: [...STARTUP.command], args: [...STARTUP.args], user: "root", cpus: 1, memory: name === "pg-1" ? GIB : GIB / 2,
      services: [{ service: "parallax-agent" as never }], devices: [net({ name: "eth0", network: network as NetworkId, names: [name], egress: false })],
    })).id as string), own);
  const machines = Object.fromEntries(MEMBERS.map((name, i) => [name, made[i]!])) as Record<MemberName, string>;
  save(directory, "machines.json", machines);
  await op.all(MEMBERS, stops, async (name, s) => {
    const about = { member: name, id: machines[name] };
    for (let ran = false; ;) {
      // The machine is read before each question to its service: one that has stopped never answers.
      const machine = await op.read("machine", about, until, s, () => client.machine.get(about.id as MachineId).catch((error: unknown) => { throw translated(error); }), (m) => `${m.phase}, wanted ${m.wanted}`);
      ran = runs(name, machine, ran) || ran;
      try {
        if (!ran) throw new Error("the machine does not run yet");
        return await op.ask("agent status", about, request, s, (call) => agents.status(cloud, machines[name], undefined, call));
      } catch (error) {
        if (s.some((one) => one.aborted) || performance.now() > until) throw new Error(`${name}: the service did not answer: ${text(error)}`);
      }
      await sleep(500, ...s);
    }
  });
  return machines;
}

/** PostgreSQL 17 with two replicas, and a client that writes ten rows a second through one connection and holds another. */
export async function preparePostgres(cloud: VirtaxCloud, machines: Readonly<Record<MemberName, string>>, stop: AbortSignal): Promise<ReliabilityChecks> {
  return within(4 * MINUTE, [stop], async (call) => {
    const views = await Promise.all(MEMBERS.map((name) => cloud.machine(machines[name], call)));
    const hosts = Object.fromEntries(MEMBERS.map((name, i) => [name, views[i]!.nets[0]!.ip])) as Record<MemberName, string>;
    const spec: PgClusterSpec = {
      hosts, allowedCidrs: [...MEMBERS.map((name) => `${hosts[name]}/32`), POOL], osUser: "postgres", binDir: "/usr/lib/postgresql/17/bin",
    };
    const exec = cloudExec(cloud, machines, call);
    await setupPostgresCluster(exec, spec);
    await startWorkload(exec, spec);
    return createCloudPostgresHooks({ cloud, originalMachines: machines, originalSpec: spec });
  });
}

/**
 * Why a journal of the coordinator is not one that a fork of this session can have written; undefined if it is. Whatever a journal names may be changed or
 * removed, with `exclusive`: so each part of it has to fit, first of all the four machines, each under its own name, as the session's own journal has them.
 */
export function admission(directory: string, session: Journal, expected: Expected): (j: Journal) => string | undefined {
  const own = (key: string) => session.owned.find((o) => o.key === key && o.id !== null)?.id;
  const machines = MEMBERS.map((name) => own(`machine-${name}`)), others = new Set([...ids(expected), ...session.owned.flatMap((o) => o.id ?? [])]);
  const { tag, session: about } = load<About>(directory, "session.json"), forks = new RegExp(`^${prefix(about, tag)}-[1-9][0-9]*$`), member = `(?:${MEMBERS.join("|")})`;
  const kinds: readonly [RegExp, string][] = [[/^network(?:-[1-9][0-9]*)?$/, "network"], [new RegExp(`^point-${member}$`), "point"], [new RegExp(`^disk-${member}-.+$`), "disk"], [new RegExp(`^machine-${member}$`), "machine"]];
  const names = (list: readonly { readonly name: string }[]) => list.map((m) => m.name).sort().join() === [...MEMBERS].sort().join();
  const subset = (list: unknown) => Array.isArray(list) && list.every((name) => (MEMBERS as readonly unknown[]).includes(name)) && new Set(list).size === list.length;
  const checks: readonly [string, (j: Journal) => boolean][] = [
    ["its name or its version", (j) => j.version === 1 && /^op-[0-9a-f]{16}$/.test(j.id) && j.tag === `parallax-${j.id}` && j.id !== session.id],
    ["its fork, which is none of this session", (j) => forks.test(j.fork)],
    ["its machines, which are not the four of this session", (j) => j.group.version === 1 && j.group.name === GROUP && names(j.group.members) && machines.every((id) => id !== undefined) &&
      j.group.members.every((m) => m.machine === own(`machine-${m.name}`)) && j.group.network === own("network")],
    ["its state", (j) => (STATES as readonly string[]).includes(j.state) && ["running", "complete", "rolled-back", "removed", "attention"].includes(j.outcome) && typeof j.pauseAsked === "boolean" &&
      subset(j.paused ?? []) && subset(j.retried ?? []) && Array.isArray(j.errors) && (j.owner === null || typeof j.owner.pid === "number")],
    ["its addresses", (j) => Array.isArray(j.members) && (j.members.length === 0 || names(j.members))],
    ["its generations", (j) => j.generations.every((g, i) => g.id === `${j.id}-${i + 1}` && subset(Object.keys(g.arm)) && ["arming", "released"].includes(g.state))],
    ["what it has made", (j) => j.owned.every((o) => kinds.some(([key, kind]) => key.test(o.key) && kind === o.kind) && ["asked", "made", "gone"].includes(o.state) &&
      (o.id === null ? o.state !== "made" : typeof o.id === "string" && o.id !== "" && !others.has(o.id))) && new Set(j.owned.map((o) => o.key)).size === j.owned.length &&
      new Set(j.owned.flatMap((o) => o.id ?? [])).size === j.owned.filter((o) => o.id !== null).length],
    ["its network", (j) => j.network === null || j.network.id === null || j.owned.some((o) => o.kind === "network" && o.id === j.network!.id)],
    ["its attempt, which the session has noted as another operation, or not at all", (j) => {
      // Written down before a fork asks for anything. A journal whose attempt has no operation on record is of a fork that never began: it names nothing that could be changed.
      const noted = attemptOf(directory, Number(j.fork.slice(j.fork.lastIndexOf("-") + 1)));
      return noted === undefined || noted.operation === null ? j.owned.length === 0 && j.generations.length === 0 && !j.pauseAsked && !j.paused?.length && j.network === null : noted.operation === j.id && noted.fork === j.fork;
    }],
    ["its result", (j) => j.result === null || (j.result.operation === j.id && j.result.fork === j.fork && j.result.group === GROUP)],
  ];
  return (j) => {
    for (const [what, good] of checks) {
      let fits = false;
      try {
        fits = good(j);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error; // a part is missing, or of another shape
      }
      if (!fits) return `this session has not written it: ${what}`;
    }
    return undefined;
  };
}
const GROUP = "pg";

/** Reads alone: what in the coordinator's directory is not this session's. */
function strange({ directory }: Where, admit: (j: Journal) => string | undefined, session: Journal): string[] {
  const read = (folder: string, judge: (value: unknown, name: string) => string | undefined) => {
    const path = join(directory, "coordinator", folder);
    return (existsSync(path) ? readdirSync(path).filter((f) => !f.startsWith(".")) : []).flatMap((file) => {
      let why: string | undefined;
      try {
        why = judge(load<unknown>(path, file), file);
      } catch (error) {
        why = `it cannot be read: ${text(error)}`;
      }
      return why === undefined ? [] : [`coordinator/${folder}/${file}: ${why}`];
    });
  };
  const machines = existsSync(join(directory, "machines.json")) ? load<Record<string, string>>(directory, "machines.json") : undefined;
  const mapped = (m: { readonly name: string; readonly machine: string }) => session.owned.some((o) => o.key === `machine-${m.name}` && o.id === m.machine);
  return [
    ...(machines && !(Object.keys(machines).length === MEMBERS.length && Object.entries(machines).every(([name, machine]) => mapped({ name, machine }))) ? ["machines.json does not name the four machines of this session"] : []),
    ...read("groups", (g, file) => {
      const group = g as Group;
      return file === `${GROUP}.json` && group.version === 1 && group.name === GROUP && session.owned.some((o) => o.key === "network" && o.id !== null && o.id === group.network) && group.members.length === MEMBERS.length && new Set(group.members.map((m) => m.name)).size === MEMBERS.length && group.members.every(mapped) ? undefined : "it is not the group of this session";
    }),
    ...read("operations", (j, file) => (file === `${(j as Journal).id}.json` ? admit(j as Journal) : "its name is not that of the operation in it")),
  ];
}

// `exclusive`: the group is of four disposable machines that this session made for itself. That nobody else pauses them is asserted, and enforced by nothing.
// `admit`: whatever comes into its directory meanwhile and is not of this session is not touched either.
const coordinatorOf = ({ cloud, directory, expected, limits, pool, adopt }: Where, session: Operation): Coordinator =>
  coordinator({ cloud, state: join(directory, "coordinator"), protect: ids(expected), exclusive: true, admit: admission(directory, session.journal, expected), ...(adopt ? { adopt } : {}), ...(limits ? { limits } : {}) }, pool);

/**
 * Puts every original right, then removes what the session has made. Says what is left, and everything that anything said meanwhile about what cannot be known,
 * whatever a later look or the journals say of it: the session is not clean this time. The caller has the session's lock.
 */
export async function cleanUp(parts: Where): Promise<string[]> {
  const unknown = new Set<string>();
  try {
    const left = await clean(parts, unknown);
    const end = left.length === 0 ? "All that was there is removed; it may still arrive. Clean once more later, to look again" : "It may still arrive";
    return [...left, ...[...unknown].map((line) => `not known: ${line}. ${end}`)];
  } catch (error) {
    if (unknown.size === 0) throw error;
    return [`the cleaning did not end: ${text(error)}`, ...[...unknown].map((line) => `not known: ${line}`)];
  }
}

async function clean(parts: Where, unknown: Set<string>): Promise<string[]> {
  const { directory, say } = parts, op = sessionOf(parts);
  // Before anything is changed, also before anything of this session is: the coordinator's records here are about its own four machines, or nothing is done.
  const wrong = strange(parts, admission(directory, op.journal, parts.expected), op.journal);
  if (wrong.length > 0) return wrong.map((line) => `${line}; nothing was touched`);
  const c = coordinatorOf(parts, op), forks = new Map((await c.list()).map((j) => [j.id, j.fork]));
  const heard = <T extends RecoverResult>(r: T): T => {
    for (const d of r.doubts ?? []) unknown.add(`${forks.get(r.operation) ?? "?"} (${r.operation}): ${d}`);
    return r;
  };
  // First what may have left originals paused.
  const results = (await c.recover()).map(heard);
  // What cannot be known of a fork, a request without an answer, is no reason to keep the session's machines: once they are removed, nothing that still
  // arrives about an original finds one. It is taken note of here, on the session's behalf, and it is said. So is a note that could not be written for certain.
  for (const j of await c.list()) {
    const found = results.findLast((r) => r.operation === j.id);
    if (j.outcome !== "attention" || !found || found.errors.length > 0 || !found.doubts?.length) continue;
    const closed = heard(await c.acknowledge(j.fork, found.report));
    results.push(closed);
    if (closed.outcome === "attention") for (const e of closed.errors) unknown.add(`${j.fork} (${j.id}): whether it is closed: ${e}`);
  }
  for (const fork of await c.list()) {
    if (fork.outcome !== "complete") continue;
    const removed = heard(await c.remove(fork.fork));
    results.push(removed);
    say(`${fork.fork}: ${removed.outcome}`);
  }
  const last = (await c.recover()).map(heard), lost: string[] = [];
  try {
    save(directory, "recovery.json", [...results, ...last]);
  } catch (error) {
    lost.push(`recovery.json could not be written: ${text(error)}`);
  }
  // Its answer may be `attention` where the journal is not: when it could not look.
  const unsure = last.filter((r) => r.outcome === "attention" || r.outcome === "running");
  if (unsure.length > 0) return [...lost, ...unsure.flatMap((r) => [`${r.operation} needs attention`, ...r.errors])];
  const bad = (await c.list()).filter((j) => j.outcome !== "removed" && j.outcome !== "rolled-back");
  // A machine that may still be needed to put another one right is not removed.
  if (bad.length > 0) return [...lost, ...bad.flatMap((j) => [`${j.id} is ${j.outcome}`, ...j.errors])];
  // What the session asked for without an answer, and is not there, may still be made: the session is not clean then, whatever the inventory shows now.
  const { errors, doubts } = await op.back(true);
  for (const d of doubts) unknown.add(`the session: ${d}`);
  op.journal.errors.push(...errors);
  if (errors.length === 0 && doubts.length > 0) op.acknowledge(doubts);
  const wanted = errors.length > 0 ? "attention" : "removed";
  if ((await op.rest(wanted)) !== wanted || op.unwritten !== undefined) errors.push(op.unwritten ?? op.journal.errors.at(-1)!);
  // No look that finds nothing shows that nothing will come. The next cleaning looks again.
  return [...lost, ...errors];
}

function manifest(directory: string): string {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => relative(directory, join(f.parentPath, f.name)));
  const lines = files.filter((f) => f !== "MANIFEST.sha256").sort().map((f) => `${sha256(join(directory, f))}  ${f}\n`).join("");
  writeFileSync(join(directory, "MANIFEST.sha256"), lines, { mode: 0o600 });
  return createHash("sha256").update(lines).digest("hex");
}

/** The session's own records that are written before its attempts and by nothing afterwards; of its own events, which the cleaning adds to, the part that was there. */
const SETUP = "setup.json";
interface Setup { readonly version: 1; readonly files: Readonly<Record<string, { readonly bytes: number; readonly sha256: string }>> }
/** What a process sealed, and the SHA-256 of setup.json as it wrote it. */
interface Sealed { readonly setup: Setup; readonly sha256: string }
const digest = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const ownEvents = (operation: string): string => `session/evidence/${operation}/events.jsonl`;
const setupFiles = (operation: string): string[] => ["before.json", "session.json", "machines.json", `coordinator/groups/${GROUP}.json`, ownEvents(operation)];

/**
 * When the attempts begin: what each of those records is, by its length and its SHA-256, written down in setup.json. A record that is not there then ends
 * the session before a fork is made. `versions`: which commit this is has to be on record too, as the command line writes it.
 */
function seal(directory: string, operation: string, versions: boolean): Sealed {
  const names = [...setupFiles(operation), ...(versions || existsSync(join(directory, "versions.json")) ? ["versions.json"] : [])].sort();
  const setup: Setup = { version: 1, files: Object.fromEntries(names.map((name) => {
    const data = readFileSync(join(directory, name));
    return [name, { bytes: data.length, sha256: digest(data) }];
  })) };
  replace(join(directory, SETUP), setup);
  return { setup, sha256: sha256(join(directory, SETUP)) };
}

/** At the end: what is wrong with those records now. `known`: what this very process sealed; without it setup.json is taken at its word. */
function setupProblems(directory: string, known?: Sealed): string[] {
  let setup: Setup, tag: string, sum: string;
  try {
    const data = readFileSync(join(directory, SETUP));
    sum = digest(data);
    setup = JSON.parse(data.toString("utf8")) as Setup;
    tag = load<About>(directory, "session.json").tag;
    if (setup.version !== 1 || Object.values(setup.files).some((f) => !Number.isSafeInteger(f.bytes) || !/^[0-9a-f]{64}$/.test(f.sha256))) throw new Error("it is not what a session writes");
  } catch (error) {
    return [`${SETUP}, or session.json, is missing or cannot be read: ${text(error)}`];
  }
  if (known !== undefined && (sum !== known.sha256 || canonical(known.setup) !== canonical(setup))) return [`${SETUP} is not what was written when the attempts began`];
  const problems = setupFiles(String(tag).slice("parallax-".length)).filter((name) => !Object.hasOwn(setup.files, name)).map((name) => `${SETUP} does not name ${name}`);
  for (const [name, was] of Object.entries(setup.files)) {
    let data: Uint8Array;
    try {
      data = readFileSync(join(directory, name));
    } catch {
      problems.push(`${name} is gone since the attempts began`);
      continue;
    }
    const grows = name.endsWith("/events.jsonl"), then = grows ? data.subarray(0, was.bytes) : data;
    if (then.length !== was.bytes || digest(then) !== was.sha256) problems.push(`${name} ${grows ? "does not begin with what it had" : "is not what it was"} when the attempts began`);
  }
  return problems;
}

/** Every attempt is one of this session, by its name; and every fork that counts is one of the session's own four machines, each under its own name. */
export async function identityProblems(directory: string): Promise<string[]> {
  const problems: string[] = [];
  try {
    const { tag, session } = load<About>(directory, "session.json"), machines = load<Record<string, string>>(directory, "machines.json");
    for (const r of await readAttemptsFile(join(directory, "attempts.jsonl"))) {
      if (r.fork.group !== GROUP || r.fork.fork !== `${prefix(session, tag)}-${r.attempt}`) problems.push(`attempt ${r.attempt}: ${r.fork.fork} of ${r.fork.group} is not the name of this session's attempt ${r.attempt}`);
      if (r.success && !(r.fork.members.length === MEMBERS.length && MEMBERS.every((name) => r.fork.members.some((m) => m.name === name && m.original === machines[name])))) {
        problems.push(`attempt ${r.attempt}: its fork is not one of the four machines of this session`);
      }
    }
  } catch (error) {
    problems.push(`whether every attempt is of this session cannot be told: ${text(error)}`);
  }
  return problems;
}

/**
 * The manifest is the last to read every file. What is wrong between it, what is on disk now, and what was recorded: a file of an attempt, or a record of
 * the session's own, that went or was changed after the evidence was judged for the last time is found here, and so is an attempt that is no longer in the
 * list; a record that the end of a session has to leave is named if it is not there. `known`: what this very process wrote: its attempts, and its seal.
 */
export async function manifestProblems(directory: string, known: { readonly records?: readonly AttemptRecord[]; readonly setup?: Sealed } = {}): Promise<string[]> {
  const listed = new Map(readFileSync(join(directory, "MANIFEST.sha256"), "utf8").split("\n").filter(Boolean).map((line) => [line.slice(66), line.slice(0, 64)]));
  const problems = [SETUP, "session.json", "before.json", "machines.json", "after.json", "recovery.json", "attempts.jsonl", "summary.json", "report.md", "verdict.json"].filter((name) => !listed.has(name)).map((name) => `${name} is not there at the end`);
  const records = await readAttemptsFile(join(directory, "attempts.jsonl"));
  if (known.records !== undefined && canonical(known.records) !== canonical(records)) problems.push("attempts.jsonl is not what was written into it");
  for (const r of records) for (const [name, was] of Object.entries(r.files)) {
    if (listed.get(name) !== was) problems.push(`attempt ${r.attempt}: ${name} ${listed.has(name) ? "was changed" : "is gone"} after the evidence was judged`);
  }
  // And on disk, as it is now: nothing of an attempt is gone, changed or added, and what the session sealed is what it was. The manifest has that with the digests of the seal.
  problems.push(...await filesProblems(directory, join(directory, "coordinator"), records), ...setupProblems(directory, known.setup));
  let sealed: Setup["files"] = {};
  try {
    sealed = load<Setup>(directory, SETUP).files;
  } catch { /* said above */ }
  for (const [name, was] of Object.entries(sealed)) {
    if (!name.endsWith("/events.jsonl") && listed.get(name) !== was?.sha256) problems.push(`${name} ${listed.has(name) ? "was changed" : "is gone"} after the evidence was judged`);
  }
  return [...new Set(problems)];
}

/** After the cleaning: everything as it was before. */
async function afterwards({ cloud, directory, expected, say }: Pick<Parts, "cloud" | "directory" | "expected" | "say">): Promise<string[]> {
  const before = load<{ milestone: unknown[] }>(directory, "before.json");
  const [inventory, milestone] = await within(30_000, always, (call) => Promise.all([cloud.list(call), protectedMachines(cloud.client, expected)]));
  save(directory, "after.json", { inventory, milestone });
  const wrong: string[] = [];
  if (canonical(keyed(inventory)) !== canonical([...expected.inventory].sort())) wrong.push(`the inventory is not as before: ${keyed(inventory).filter((i) => !expected.inventory.includes(i)).join(", ") || "something is missing"}`);
  if (canonical(JSON.parse(JSON.stringify(milestone))) !== canonical(before.milestone)) wrong.push("a machine of Milestone 0 is not as before");
  say(wrong.length === 0 ? "ok   the inventory and Milestone 0 are as before" : `FAIL ${wrong.join("; ")}`);
  return wrong;
}

const prefix = (session: Session, tag: string): string => `${session.name.toLowerCase()}${tag.slice(-4)}`;
/**
 * After the cleaning, which is the last to write any of it: the evidence of every attempt is judged once more, and the summary and the report are made again.
 * Answers what is wrong with it. The session does not pass then, however its attempts were judged at the time.
 */
async function finish(directory: string, session: Session, checks: Pick<ReliabilityChecks, "judge" | "requiredChecks" | "requiredEvidenceFiles"> | undefined, records?: readonly AttemptRecord[], setup?: Sealed): Promise<{ met: boolean; problems: string[] }> {
  const problems = await recheck({ outDir: directory, coordinatorState: join(directory, "coordinator"), alone: true, ...(checks ? { checks } : {}), ...(records ? { records } : {}) });
  // And the session's own: what it wrote before the attempts is still that, and every attempt is one of its own machines.
  problems.push(...setupProblems(directory, setup), ...await identityProblems(directory));
  const { met } = await writeSummary(directory, session.required, problems);
  writeFileSync(join(directory, "report.md"), await renderReportFromFile(join(directory, "attempts.jsonl"), { required: session.required, problems }), { mode: 0o600 });
  return { met, problems };
}

/** After a killed runner: the attempt it was in is recorded as failed, and the summary and the report are made again. */
export async function account(directory: string): Promise<void> {
  const { tag, session, simulated } = load<About>(directory, "session.json");
  if ((await recordLost(directory, GROUP, prefix(session, tag), simulated === true, join(directory, "coordinator"))).length === 0) return;
  await finish(directory, session, simulated ? undefined : postgresJudge);
}

let begun = false;
/** One whole session, from the gate to the manifest. */
export async function run(parts: Parts): Promise<0 | 1 | 2> {
  const { cloud, directory, session, say, cancel } = parts;
  const errors: string[] = [];
  let met = false, left: string[] = [], judged: { checks: ReliabilityChecks; records: readonly AttemptRecord[] } | undefined, sealed: Sealed | undefined;
  await gate(parts);
  begun = true;
  const unlock = locked(directory), op = sessionOf(parts, true), { tag } = op.journal;
  await op.save();
  replace(join(directory, "session.json"), { version: 1, tag, session, startedAt: op.journal.startedAt, image: POSTGRES, ...(parts.simulated ? { simulated: true } : {}) });
  try {
    const setup = AbortSignal.any([cancel, AbortSignal.timeout(session.setup)]);
    const machines = await makeMachines(parts, op, setup);
    await op.save(); // with what the events of the last step may have lost
    say("setting up the application");
    const checks = await parts.prepare(cloud, machines, setup);
    if (!parts.simulated && !checks.requiredChecks?.length) throw new Error("the checks do not say which of them the acceptance asks for");
    const c = coordinatorOf(parts, op);
    await c.createGroup(GROUP, machines, setup);
    // From here on nothing writes what the session has said of itself: it is sealed, and held against that at the end.
    sealed = seal(directory, op.journal.id, !parts.simulated);
    say(`forking, until ${session.required} in a row have passed`);
    const result = await runReliability({
      coordinator: c, cloud, group: GROUP, checks, outDir: directory, coordinatorState: join(directory, "coordinator"), required: session.required, maxAttempts: session.maxAttempts, maxDurationMs: session.attempts, lastAttemptMs: 2 * MINUTE,
      stopOnFirstFailure: session.stopOnFirstFailure, signal: cancel, handleSigint: false, callTimeoutMs: 20_000, forkPrefix: prefix(session, tag),
      onAttempt: (r) => say(`attempt ${r.attempt}: ${r.success ? "passed" : `FAILED: ${r.reasons.join("; ")}`}; in a row ${r.consecutive}; originals paused ${r.fork.timings.paused ?? "-"} ms, re-armed ${r.fork.rearms.length} times`),
      ...(parts.simulated ? { simulated: true } : {}),
    });
    judged = { checks, records: result.records };
    met = result.summary.met;
    if (!met) errors.push(`ended: ${result.stoppedReason}`);
  } catch (error) {
    errors.push(text(error));
  }
  say("cleaning up");
  try {
    left = await cleanUp(parts);
    if (left.length === 0) left = await afterwards(parts);
    if (op.journal.evidenceLost || sessionOf(parts).journal.evidenceLost) errors.push("the session's own journal or events could not always be written");
  } catch (error) {
    left.push(`the cleaning did not end: ${text(error)}`);
  }
  const problems: string[] = [];
  if (judged) {
    try {
      const end = await finish(directory, session, judged.checks, judged.records, sealed);
      met &&= end.met;
      problems.push(...end.problems);
      errors.push(...end.problems.map((problem) => `evidence: ${problem}`));
    } catch (error) {
      met = false;
      errors.push(`the evidence could not be judged once more: ${text(error)}`);
    }
  }
  try {
    unlock();
  } catch (error) {
    left.push(`the session's lock could not be given back: ${text(error)}`);
  }
  let passed = met && errors.length === 0 && left.length === 0;
  say("writing the verdict and the manifest");
  // Said before it is written: that may fail, and what is left has to be known all the same.
  for (const line of errors) say(`     ${line}`);
  for (const line of left) say(`LEFT ${line}`);
  const verdict = () => save(directory, "verdict.json", { version: 1, session: session.name, met, passed, errors, left, endedAt: new Date().toISOString(), ...(parts.simulated ? { simulated: true } : {}) });
  verdict();
  let sum = manifest(directory);
  if (passed) {
    // The manifest read every file after all else. A session passes only if what its attempts recorded of their files is in it and on disk as it was, the list
    // of the attempts and the session's own records are what this process wrote, and the records of its end are there: whatever went or was changed between
    // the last judgement and now is found by this, and what goes later by the manifest itself.
    const late = await manifestProblems(directory, { ...(judged ? { records: judged.records } : {}), ...(sealed ? { setup: sealed } : {}) }).catch((error: unknown) => [`the manifest could not be held against the attempts: ${text(error)}`]);
    if (late.length > 0) {
      met = passed = false;
      errors.push(...late.map((problem) => `evidence: ${problem}`));
      for (const line of late) say(`     evidence: ${line}`);
      try {
        await writeSummary(directory, session.required, [...problems, ...late]);
        writeFileSync(join(directory, "report.md"), await renderReportFromFile(join(directory, "attempts.jsonl"), { required: session.required, problems: [...problems, ...late] }), { mode: 0o600 });
      } catch (error) {
        errors.push(`the summary could not be written again: ${text(error)}`);
      }
      verdict();
      sum = manifest(directory);
    }
  }
  say(`session ${session.name}: ${passed ? "PASS" : "NOT PASSED"}; manifest ${sum}`);
  if (left.length > 0) say(`Run now: node cli/bench/live.ts clean ${directory}`);
  return left.length > 0 ? 2 : passed ? 0 : 1;
}

// ---------------------------------------------------------------- command line

function versions(commit: string): Record<string, string> {
  const git = (...words: string[]) => execFileSync("git", ["-C", ROOT, ...words], { encoding: "utf8" }).trim();
  const head = git("rev-parse", "HEAD"), dirty = git("status", "--porcelain");
  if (head !== commit) throw new Error(`this is commit ${head}, not the approved ${commit}`);
  if (dirty) throw new Error("the working tree is not clean");
  const sdk = (JSON.parse(readFileSync(join(ROOT, "cli/node_modules/virtax/package.json"), "utf8")) as { version: string }).version;
  if (sdk !== "0.1.19") throw new Error(`the SDK is ${sdk}, not 0.1.19`);
  for (const [name, wanted] of Object.entries(ACCEPTED)) {
    const path = join(EVIDENCE, name);
    if (sha256(join(path, "MANIFEST.sha256")) !== wanted) throw new Error(`accepted evidence changed: ${name}`);
    execFileSync("sha256sum", ["--quiet", "-c", "MANIFEST.sha256"], { cwd: path });
  }
  return { commit: head, sdk, node: process.version };
}

function newDirectory(name: string): string {
  const directory = join(EVIDENCE, `phase2b3-${name}-${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}`);
  mkdirSync(directory, { mode: 0o700 });
  return directory;
}

async function main(words: string[]): Promise<number> {
  const adopt = words[0] === "clean" && words[2] === "--adopt", [command, first, commit, ...more] = adopt ? words.toSpliced(2, 1) : words;
  process.umask(0o077);
  const usage = () => {
    process.stderr.write("live.ts gate | run A|B COMMIT | clean DIRECTORY [--adopt]\n");
    return 64;
  };
  const session = SESSIONS[first ?? ""];
  if (more.length > 0 || !(command === "gate" && !first) && !(command === "run" && session && commit) && !(command === "clean" && first && !commit)) return usage();
  const about = command === "run" ? versions(commit!) : {};
  const directory = command === "clean" ? resolve(first!) : newDirectory(command === "gate" ? "gate" : `live-${session!.name}`);
  const say = (line: string) => process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${line}\n`);
  say(`evidence: ${directory}`);
  if (command === "run") save(directory, "versions.json", about);
  const cancel = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {
    say("ending; the originals are put right and everything is removed first");
    cancel.abort();
  });
  const apiKey = process.env["VIRTAX_API_KEY"] || readFileSync(join(homedir(), ".config/parallax/virtax-api-key"), "utf8").trim();
  const cloud = (await virtaxCloud({ endpoint: process.env["VIRTAX_API"] || "127.0.0.1", apiKey })) as VirtaxCloud;
  const parts = { cloud, directory, expected: EXPECTED, say };
  try {
    if (command === "gate") {
      await gate(parts);
      say(`GATE PASS; manifest ${manifest(directory)}`);
      return 0;
    }
    if (command === "clean") {
      checked(directory);
      const unlock = locked(directory);
      let left = await cleanUp({ ...parts, adopt });
      if (left.length === 0) left = await afterwards(parts);
      for (const line of left) say(`LEFT ${line}`);
      const damaged = await account(directory).then(() => undefined, text);
      if (damaged !== undefined) say(`the attempts cannot be counted: ${damaged}`);
      unlock();
      save(directory, "clean.json", { version: 1, left, damaged: damaged ?? null, endedAt: new Date().toISOString() });
      say(`${left.length === 0 ? "clean" : "NOT CLEAN"}; manifest ${manifest(directory)}`);
      return left.length > 0 ? 2 : damaged === undefined ? 0 : 1;
    }
    return await run({ ...parts, session: session!, prepare: preparePostgres, cancel: cancel.signal });
  } finally {
    await cloud.close().catch(() => {});
  }
}

if (import.meta.main) {
  const status = await main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`live.ts: ${text(error)}\n`);
    // Of a cleaning that did not end, and of a session that had begun, nobody can say that nothing is left.
    return process.argv[2] === "clean" || begun ? 2 : 1;
  });
  await Promise.all([process.stdout, process.stderr].map((stream) => new Promise((done) => stream.write("", done))));
  process.exit(status); // also if a request, or a connection, never got an answer
}
