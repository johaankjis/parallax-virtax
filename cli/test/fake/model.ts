// A small coordinator of the harness's own: only good enough to run the tests, and to be broken on purpose by mutants.test.ts.
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { GroupConfig, GuestServiceStatus } from "../../../agent/interface.ts";
import { AGENT_RPC } from "../../../agent/interface.ts";
import { CloudError, LIMITS, UsageError } from "../../src/types.ts";
import type {
  BranchMember, Call, Coordinator, ForkResult, Group, Item, Journal, Kind, Limits, MachineView, Mark, Outcome, Owned, Rearm, RecoverResult, Setup, State,
} from "../../src/types.ts";

export const MUTANTS = [
  "resume-early", "capture-early", "no-resume-on-failure", "release-to-fork", "remove-by-name", "journal-after", "repeat-unknown-create",
  "ignore-late-pause", "ignore-late-create", "continue-expired", "rearm-beyond", "rearm-non-opening", "egress-on", "ignore-stuck",
  "skip-mirror", "ignore-protect", "take-live-owner",
] as const;
export type Mutant = (typeof MUTANTS)[number];

type Owner = { pid: number; started: string };
const started = (pid: number) => {
  try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()!.split(" ")[19]!; } catch { return ""; }
};
const kindOf = (e: unknown) => (e instanceof CloudError ? e.kind : undefined);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const block = (range: string) => {
  const [ip = "", bits = "32"] = range.split("/");
  const size = 2 ** (32 - Number(bits));
  const first = Math.floor(ip.split(".").reduce((a, p) => a * 256 + Number(p), 0) / size) * size;
  return [first, first + size - 1] as const;
};
/** All of them, and no failure before the others have ended. */
async function all<T>(work: Promise<T>[]): Promise<T[]> {
  const done = await Promise.allSettled(work);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => (d as PromiseFulfilledResult<T>).value);
}

export function coordinator(setup: Setup, mutant?: Mutant): Coordinator {
  const limits: Limits = { ...LIMITS, ...setup.limits };
  const { cloud, state } = setup;
  const protect = new Set(mutant === "ignore-protect" ? [] : setup.protect);
  const alive = setup.alive ?? ((o: Owner) => started(o.pid) === o.started);
  const me: Owner = { pid: process.pid, started: started(process.pid) };
  for (const dir of ["", "groups", "operations", "locks"]) mkdirSync(join(state, dir), { recursive: true, mode: 0o700 });

  const file = (path: string, value: unknown) => {
    const fd = openSync(`${path}.tmp`, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(value));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(`${path}.tmp`, path);
  };
  let writes: Promise<unknown> = Promise.resolve();
  const save = (j: Journal) => {
    const next = writes.then(async () => {
      file(join(state, "operations", `${j.id}.json`), j);
      await setup.onJournal?.(structuredClone(j));
    });
    writes = next;
    return next;
  };
  const read = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
  const journals = () => readdirSync(join(state, "operations")).filter((n) => n.endsWith(".json")).map((n) => read<Journal>(join(state, "operations", n)));
  const groupPath = (name: string) => {
    if (!/^[a-z0-9-]{1,40}$/.test(name)) throw new UsageError(`bad name ${name}`);
    return join(state, "groups", `${name}.json`);
  };

  /** Lock files are numbered; whoever makes the next one holds the group. */
  const lock = (group: string): (() => void) | null => {
    const numbers = readdirSync(join(state, "locks")).filter((n) => n.startsWith(`${group}.`)).map((n) => Number(n.split(".").pop()));
    const top = Math.max(0, ...numbers);
    if (top && mutant !== "take-live-owner") {
      const text = readFileSync(join(state, "locks", `${group}.${top}`), "utf8");
      if (text !== "free" && (text === "" || alive(JSON.parse(text) as Owner))) return null;
    }
    const path = join(state, "locks", `${group}.${top + 1}`);
    try { writeFileSync(path, JSON.stringify(me), { flag: "wx" }); } catch { return null; }
    return () => writeFileSync(path, "free");
  };

  const one = <T>(work: (call: Call) => Promise<T>, cancel?: AbortSignal, ms = limits.request): Promise<T> => {
    const timeout = AbortSignal.timeout(Math.max(1, ms));
    return work({ signal: cancel ? AbortSignal.any([timeout, cancel]) : timeout });
  };
  const rpc = async (machine: string, method: string, request: Uint8Array | object, cancel?: AbortSignal) => {
    const bytes = request instanceof Uint8Array ? request : new TextEncoder().encode(JSON.stringify(request));
    return JSON.parse(new TextDecoder().decode(await one((c) => cloud.agent(machine, method, bytes, c), cancel))) as GuestServiceStatus;
  };
  const release = (machine: string, generation: string) => rpc(machine, AGENT_RPC.release, { generation });
  const gateless = (s: GuestServiceStatus) => mutant === "continue-expired" ? s.worker === "exited"
    : s.worker === "exited" && (s.status === null || s.status.gate === "removed");

  // ------------------------------------------------------------ recovery and removal

  /** Repeats until it is so or recovery's time is over. */
  async function insist(deadline: number, what: string, work: () => Promise<boolean>): Promise<void> {
    let last = "";
    for (;;) {
      try { if (await work()) return; } catch (e) { last = message(e); }
      if (performance.now() > deadline) throw new Error(`${what}: not so in time ${last}`);
      await sleep(limits.poll);
    }
  }

  async function restore(j: Journal, deadline: number, actions: string[], taken: boolean): Promise<void> {
    const errors: string[] = [];
    const settled = performance.now() + (mutant === "ignore-late-pause" ? 0 : limits.settle);
    await Promise.all(j.group.members.map((m) => insist(deadline, `resume ${m.name}`, async () => {
      if (mutant === "no-resume-on-failure") return true;
      const view = await one((c) => cloud.machine(m.machine, c));
      if (view.phase === "running" && view.wanted === "running") return !j.pauseAsked || performance.now() >= settled;
      if (taken && setup.exclusive !== true) { // another run's pause
        j.doubts = [...(j.doubts ?? []), `original ${m.name} (${m.machine}) is ${view.phase}: it is not resumed`];
        return true;
      }
      actions.push(`resume ${m.name}`);
      await one((c) => cloud.resume(m.machine, c));
      return false;
    }).catch((e) => { errors.push(message(e)); })));
    const generation = j.generations.at(-1);
    if (generation) {
      const unknownFor = performance.now() + limits.settle;
      await Promise.all(j.group.members.map((m) => insist(deadline, `release ${m.name}`, async () => {
        if (!generation.arm[m.name]) return true;
        try {
          actions.push(`release ${m.name}`);
          return gateless(await release(m.machine, generation.id));
        } catch (e) {
          if (kindOf(e) === "missing") return performance.now() >= unknownFor || generation.state === "released";
          throw e;
        }
      }).catch((e) => { errors.push(message(e)); })));
    }
    if (errors.length) throw new Error(errors.join("; "));
    j.pauseAsked = false;
    await save(j);
  }

  async function removeOne(kind: Kind, id: string, deadline: number): Promise<void> {
    await insist(deadline, `remove ${kind} ${id}`, async () => {
      try {
        if (kind === "machine") { await one((c) => cloud.stop(id, c)); await one((c) => cloud.removeMachine(id, c)); }
        else if (kind === "disk") await one((c) => cloud.removeDisk(id, c));
        else if (kind === "point") await one((c) => cloud.removePoint(id, c));
        else await one((c) => cloud.removeNetwork(id, c));
      } catch (e) {
        if (kindOf(e) !== "missing") throw e;
      }
      return true;
    });
  }

  /** Machines, then disks, points, network. Things asked for and never answered are looked for until `settle` has passed. */
  async function clear(j: Journal, deadline: number, actions: string[], look: boolean): Promise<void> {
    const marked = (o: Owned, i: Item) => i.kind === o.kind && i.tags.includes(j.tag) && i.labels["parallax-key"] === o.key;
    const settled = performance.now() + (mutant === "ignore-late-create" || !look ? 0 : limits.settle);
    for (;;) {
      const asked = j.owned.filter((o) => o.state === "asked");
      let listed: readonly Item[] = [];
      await insist(deadline, "list", async () => { listed = await one((c) => cloud.list(c, j.tag)); return true; });
      const found = new Map<string, Kind>(), foreign = new Set<string>();
      for (const o of j.owned) {
        if (o.state === "made" && o.id) found.set(o.id, o.kind);
        for (const i of listed) if (marked(o, i) && o.id !== i.id) {
          if (setup.adopt !== true) { foreign.add(`${o.key}: ${i.id} has its marks, and no answer says that this operation made it`); continue; }
          found.set(i.id, i.kind);
          o.id = i.id;
        }
      }
      await save(j); // the IDs, before anything goes
      if (mutant === "remove-by-name") {
        let everything: readonly Item[] = [];
        await insist(deadline, "list", async () => { everything = await one((c) => cloud.list(c)); return true; });
        const names = new Set(listed.map((i) => `${i.kind} ${i.name}`));
        for (const i of everything) if (names.has(`${i.kind} ${i.name}`)) found.set(i.id, i.kind);
      }
      const errors: unknown[] = [];
      for (const kind of ["machine", "disk", "point", "network"] as const) {
        await Promise.all([...found].filter(([, k]) => k === kind).map(([id]) => {
          actions.push(`remove ${kind} ${id}`);
          return removeOne(kind, id, deadline).catch((e) => { errors.push(e); });
        }));
      }
      if (errors.length && performance.now() > deadline) throw errors[0];
      const late = asked.length > 0 && performance.now() < settled;
      if (!errors.length && !late && foreign.size) throw new Error([...foreign].join("; "));
      if (!errors.length && !late) {
        for (const o of j.owned) if (o.state === "made" || o.id) o.state = "gone";
        return save(j);
      }
      await sleep(limits.poll);
    }
  }

  async function rollBack(j: Journal, actions: string[], look: boolean, taken = false): Promise<void> {
    const deadline = performance.now() + limits.recovery;
    try {
      delete j.doubts;
      await restore(j, deadline, actions, taken);
      await clear(j, deadline, actions, look);
      j.outcome = j.doubts ? "attention" : "rolled-back";
    } catch (e) {
      j.errors.push(message(e));
      j.outcome = "attention";
    }
    if (j.result) j.result = { ...j.result, outcome: j.outcome as ForkResult["outcome"], left: left(j), errors: j.errors };
    await save(j);
  }
  const left = (j: Journal) => j.owned.filter((o) => o.state !== "gone").map(({ kind, key, id }) => ({ kind, key, id }));

  // ------------------------------------------------------------ the way forward

  async function fork(j: Journal, request: Parameters<Coordinator["fork"]>[0], cancel: AbortSignal | undefined): Promise<ForkResult> {
    const begun = performance.now();
    const rearms: Rearm[] = [];
    let reached: State = "planned";
    const branches: BranchMember[] = [];
    const stop = () => { if (cancel?.aborted) throw new Error("cancelled"); };
    const ask = async <T>(work: (call: Call) => Promise<T>, ms?: number) => { stop(); return one(work, cancel, ms); };
    const enter = async (s: State) => { stop(); j.state = reached = s; await save(j); };
    const until = async <T>(ms: number, what: string, work: () => Promise<T | undefined>): Promise<T> => {
      const end = performance.now() + ms;
      for (;;) {
        stop();
        const value = await work();
        if (value !== undefined) return value;
        if (performance.now() > end) throw new Error(`${what} took too long`);
        await sleep(limits.poll);
      }
    };
    const agent = async (id: string, method: string, body: Uint8Array | object) => { stop(); return rpc(id, method, body, cancel); };

    /** Asked in the journal, sent, then made in the journal. */
    const make = async <T>(kind: Kind, key: string, send: (mark: Mark) => Promise<T>, id: (value: T) => string): Promise<T> => {
      const owned: Owned = { kind, key, id: null, state: "asked" };
      const mark = { name: `${j.fork}-${key}`, tag: j.tag, key };
      if (mutant !== "journal-after") { j.owned.push(owned); await save(j); }
      stop();
      let value: T;
      try { value = await send(mark); } catch (e) {
        if (mutant !== "repeat-unknown-create" || kindOf(e) !== "unknown") throw e;
        value = await send(mark);
      }
      if (mutant === "journal-after") j.owned.push(owned);
      owned.id = id(value);
      owned.state = "made";
      await save(j);
      return value;
    };

    try {
      await save(j);
      const members = j.group.members;
      const views = await all(members.map((m) => ask((c) => cloud.machine(m.machine, c))));
      const nets = views.map((v, n) => {
        const net = v.nets.find((x) => x.network === j.group.network);
        if (!net || v.phase !== "running" || v.wanted !== "running") throw new Error(`${members[n]!.name} is not fit`);
        return net;
      });
      const taken = (await ask((c) => cloud.networks(c))).flatMap((n) => (n.range ? [block(n.range)] : []));
      const third = [...Array(200).keys()].map((n) => n + randomBytes(1)[0]!).map((n) => n % 256)
        .find((n) => { const [a, b] = block(`10.213.${n}.0/24`); return !taken.some(([x, y]) => x <= b && a <= y); });
      if (third === undefined) throw new Error("no free range");
      const range = `10.213.${third}.0/24`;
      j.network = { range, id: null };
      j.members = members.map((m, n) => ({ name: m.name, old: nets[n]!.ip, new: `10.213.${third}.${10 + n}` }));
      const network = await make("network", "network", (mark) => ask((c) => cloud.createNetwork(range, mark, c)), (id) => id);
      j.network = { range, id: network };
      await enter("network-ready");

      // Arm all, and again only while a connection is opening.
      let generation = "";
      let reports: GuestServiceStatus[] = [];
      for (let attempt = 0; ; attempt++) {
        generation = `g-${randomBytes(6).toString("hex")}`;
        const arm = Object.fromEntries(members.map((m) => {
          const config: GroupConfig = { version: 1, generation, self: m.name, members: j.members, max_gate_seconds: limits.watchdog };
          return [m.name, Buffer.from(JSON.stringify(config)).toString("base64")];
        }));
        j.generations.push({ id: generation, arm, state: "arming" });
        await enter("arming");
        reports = await all(members.map(async (m) => {
          await agent(m.machine, AGENT_RPC.arm, Buffer.from(arm[m.name]!, "base64"));
          return until(limits.armed, "arming", async () => {
            const s = await agent(m.machine, AGENT_RPC.status, { generation });
            if (s.worker === "exited" || s.worker === "interrupted") throw new Error(`${m.name}: ${s.error ?? "worker ended"}`);
            return s.status?.phase === "armed" && s.status.gate === "closed" && s.generation === generation ? s : undefined;
          });
        }));
        const flows = new Set(reports.flatMap((s) => s.status!.flows.map((f) => `${s.status!.self} ${f.local_port} ${f.peer} ${f.peer_port}`)));
        const unmirrored = reports.some((s) => s.status!.flows.some((f) => !flows.has(`${f.peer} ${f.peer_port} ${s.status!.self} ${f.local_port}`)));
        const opening = reports.some((s) => (s.status!.skipped.not_established["SYN_SENT"] ?? 0) + (s.status!.skipped.not_established["SYN_RECV"] ?? 0) > 0);
        if (!opening && (!unmirrored || mutant === "skip-mirror")) break;
        const again = opening || mutant === "rearm-non-opening";
        if (!again || attempt >= limits.rearms + (mutant === "rearm-beyond" ? 3 : 0)) throw new Error("the connections are not fit to carry");
        rearms.push({ generation, reason: "connection-opening", states: Object.fromEntries(reports.map((s) => [s.status!.self, s.status!.skipped.not_established])) });
        await all(members.map((m) => until(limits.request, "release", async () => {
          const s = await release(m.machine, generation);
          return gateless(s) ? true : undefined;
        })));
        await all(members.map(async (m) => {
          if ((await ask((c) => cloud.machine(m.machine, c))).phase !== "running") throw new Error(`${m.name} does not run`);
        }));
      }
      await enter("armed");

      const points: string[] = [];
      const capture = async (m: (typeof members)[number], n: number) => {
        const point = await make("point", `point-${m.name}`, (mark) => ask((c) => cloud.capture(m.machine, mark, c)), (p) => p.id);
        points[n] = point.id;
      };
      const ready = () => all(points.map((id) => ask((c) => cloud.pointReady(id, c), limits.create)));
      const pause = async (m: (typeof members)[number]) => {
        await ask((c) => cloud.pause(m.machine, c));
        await until(limits.armToPause, "pause", async () => ((await ask((c) => cloud.machine(m.machine, c))).phase === "paused" ? true : undefined));
      };
      j.pauseAsked = true;
      await enter("pausing");
      if (mutant === "capture-early") {
        await all(members.map(async (m, n) => { await pause(m); await capture(m, n); }));
      } else {
        await all(members.map(pause));
        await enter("paused");
        await enter("capturing");
        await all(members.map(capture));
      }
      if (mutant !== "resume-early") await ready();
      await enter("captured");

      const running = async () => {
        await all(members.map((m) => ask((c) => cloud.resume(m.machine, c))));
        await all(members.map(async (m) => {
          await until(limits.request, "resume", async () => ((await ask((c) => cloud.machine(m.machine, c))).phase === "running" ? true : undefined));
          const s = await agent(m.machine, AGENT_RPC.status, { generation });
          const armed = s.status?.phase === "armed" && s.worker === "running";
          if (!armed && mutant !== "continue-expired") throw new Error(`${m.name} was not armed after its resume: discard the capture`);
        }));
      };
      await enter("resuming");
      await running();
      if (mutant === "resume-early") await ready();
      j.pauseAsked = false;
      await enter("resumed");

      await enter("releasing");
      await all(members.map((m) => until(limits.held, "release", async () => {
        const s = await agent(m.machine, AGENT_RPC.release, { generation });
        if (s.worker !== "exited") return undefined;
        if (!(mutant === "continue-expired" || (s.status?.phase === "released" && s.status.gate === "removed" && s.exit_code === 0))) throw new Error(`${m.name} was not released: ${s.status?.phase}`);
        return true;
      })));
      j.generations.at(-1)!.state = "released";
      await enter("released");

      await enter("copying");
      const disks = await all(members.map(async (m, n) => {
        const point = await ask((c) => cloud.pointReady(points[n]!, c), limits.create);
        const copies: Record<string, string> = {};
        for (const [name, frozen] of Object.entries(point.disks)) {
          copies[name] = await make("disk", `disk-${m.name}-${name}`, (mark) => ask((c) => cloud.copyDisk(frozen, mark, c)), (id) => id);
          await ask((c) => cloud.diskReady(copies[name]!, c), limits.create);
        }
        return copies;
      }));
      await enter("creating");
      const forks: string[] = [];
      await all(members.map(async (m, n) => {
        const view: MachineView = views[n]!;
        const planned = j.members[n]!;
        const prepared = await ask((c) => cloud.prepareFork({
          point: points[n]!, bootDisk: disks[n]!["boot"]!,
          blocks: view.blocks.filter((b) => !b.boot).map((b) => ({ name: b.name, disk: disks[n]![b.name]!, ...(b.mountAt ? { mountAt: b.mountAt } : {}) })),
          nets: [{ name: nets[n]!.name, network, ip: planned.new, names: nets[n]!.names, egress: (mutant === "egress-on" ? true : false) as false }],
        }, c));
        forks[n] = await make("machine", `machine-${m.name}`, (mark) => ask((c) => cloud.createFork(prepared, mark, c)), (id) => id);
        await ask((c) => cloud.running(forks[n]!, c), limits.create);
        const made = await ask((c) => cloud.machine(forks[n]!, c));
        if (made.nets.length !== 1 || made.nets[0]!.ip !== planned.new || (made.nets[0]!.egress !== false && mutant !== "egress-on")) throw new Error(`${m.name}'s fork is not as planned`);
        branches[n] = { name: m.name, original: m.machine, fork: forks[n]!, old: planned.old, new: planned.new, connections: reports[n]!.status!.flows.length };
      }));
      await enter("activating");
      await all(members.map(async (m, n) => {
        const seen: number[] = [];
        await until(limits.activate, `${m.name}'s activation`, async () => {
          const s = await agent(forks[n]!, AGENT_RPC.status, {});
          const r = s.status;
          if (r && (r.phase === "failed" || r.phase === "expired")) throw new Error(`${m.name}'s fork agent ${r.phase}`);
          if (!(s.worker === "running" && s.ready && r?.phase === "active" && r.gate === "open" && r.generation === generation
            && r.address === j.members[n]!.new && s.restore_hook_seen)) return undefined;
          if (r.sequence > (seen.at(-1) ?? -1)) seen.push(r.sequence);
          return seen.length >= (mutant === "ignore-stuck" ? 1 : 3) ? true : undefined;
        });
      }));
      if (mutant === "release-to-fork") await all(forks.map((id) => release(id, generation).catch(() => undefined)));
      await enter("checking");
      if (request.check) {
        const result = await ask((c) => request.check!({ operation: j.id, group: j.group.name, fork: j.fork, network, members: branches }, c), limits.create);
        if (!result.ok) throw new Error(`check: ${result.detail}`);
      }
      await enter("complete");
      j.outcome = "complete";
    } catch (e) {
      j.errors.push(cancel?.aborted ? "cancelled" : message(e));
    }
    const total = performance.now() - begun;
    j.result = {
      version: 1, operation: j.id, group: j.group.name, fork: j.fork, outcome: j.outcome === "complete" ? "complete" : "attention",
      reached, cancelled: j.outcome !== "complete" && (cancel?.aborted ?? false), errors: j.errors, rearms, members: branches,
      timings: { total, gated: null, paused: null, pausedByMember: {}, captured: null, active: null, healthy: null }, left: [],
    };
    if (j.outcome !== "complete") await rollBack(j, [], true);
    else await save(j);
    return j.result!;
  }

  const takeOver = async (j: Journal): Promise<RecoverResult | null> => {
    const unmade = j.owned.some((o) => o.state === "asked");
    const open = j.outcome === "running" || j.outcome === "attention";
    if (!open && !unmade) return null;
    if (j.owner && alive(j.owner) && j.outcome === "running" && mutant !== "take-live-owner") return null;
    const release = lock(j.group.name);
    if (!release) return null;
    const before: Outcome = j.outcome;
    const actions: string[] = [];
    try {
      // Read again: another may have finished it in between.
      j = read<Journal>(join(state, "operations", `${j.id}.json`));
      if (!open) {
        await clear(j, performance.now() + limits.recovery, actions, false).catch((e) => { j.errors.push(message(e)); });
      } else if (j.outcome === "running" || j.outcome === "attention") {
        j.owner = me;
        if (j.state === "complete" && j.outcome === "running") { j.outcome = "complete"; await save(j); }
        else {
          await save(j);
          await rollBack(j, actions, true, true);
          if (j.state === "complete" && (j.outcome as Outcome) === "rolled-back") { j.outcome = "removed"; await save(j); }
        }
      }
    } finally {
      release();
    }
    return { operation: j.id, before, outcome: j.outcome, actions, errors: j.errors };
  };

  return {
    async createGroup(name, machines, cancel) {
      const path = groupPath(name);
      if (readdirSync(join(state, "groups")).includes(`${name}.json`)) throw new UsageError(`group ${name} exists`);
      const everything = await one((c) => cloud.machines(c), cancel);
      const members = Object.entries(machines).map(([member, wanted]) => {
        const found = everything.filter((m) => m.id === wanted).concat(everything.filter((m) => m.name === wanted));
        if (found.length !== 1) throw new UsageError(`${found.length} machines are ${wanted}`);
        return { name: member, view: found[0]! };
      });
      if (members.length < 2 || new Set(members.map((m) => m.view.id)).size !== members.length) throw new UsageError("two or more machines, each once");
      for (const m of members) {
        if (protect.has(m.view.id)) throw new UsageError(`${m.view.name} is protected`);
        if (!m.view.services.includes("parallax-agent")) throw new UsageError(`${m.view.name} has no agent`);
      }
      const network = members[0]!.view.nets.find((n) => members.every((m) => m.view.nets.some((x) => x.network === n.network)))?.network;
      if (!network) throw new UsageError("no common network");
      const group: Group = { version: 1, name, network, members: members.map((m) => ({ name: m.name, machine: m.view.id })) };
      file(path, group);
      return group;
    },
    async removeGroup(name) {
      if (journals().some((j) => j.group.name === name && j.outcome !== "removed" && j.outcome !== "rolled-back")) throw new UsageError("the group has forks");
      try { readFileSync(groupPath(name)); } catch { throw new UsageError(`no group ${name}`); }
      rmSync(groupPath(name));
    },
    async fork(request, cancel) {
      let group: Group;
      try { group = read<Group>(groupPath(request.group)); } catch { throw new UsageError(`no group ${request.group}`); }
      if (!/^[a-z0-9-]{1,40}$/.test(request.name)) throw new UsageError("bad fork name");
      if (group.members.some((m) => protect.has(m.machine))) throw new UsageError("a member is protected");
      if (journals().some((j) => j.fork === request.name && j.outcome !== "removed" && j.outcome !== "rolled-back")) throw new UsageError("fork exists");
      if (cancel?.aborted) throw new UsageError("cancelled before it started");
      const unlock = lock(group.name);
      if (!unlock) throw new UsageError("the group is busy");
      const id = `op-${randomBytes(8).toString("hex")}`;
      const journal: Journal = {
        version: 1, id, tag: `parallax-${id}`, group, fork: request.name, startedAt: new Date().toISOString(), owner: me, state: "planned",
        outcome: "running", network: null, members: [], generations: [], pauseAsked: false, owned: [], errors: [], result: null,
      };
      try { return await fork(journal, request, cancel); } finally { unlock(); }
    },
    async remove(name) {
      const named = journals().filter((j) => j.fork === name);
      const j = named.find((x) => x.outcome === "complete" || x.outcome === "attention");
      if (!j) throw new UsageError(`no fork ${name}`);
      const unlock = lock(j.group.name);
      if (!unlock) throw new UsageError("the group is busy");
      const before = j.outcome;
      const actions: string[] = [];
      try {
        j.owner = me;
        await clear(j, performance.now() + limits.recovery, actions, false);
        j.outcome = "removed";
      } catch (e) {
        j.errors.push(message(e));
        j.outcome = "attention";
      } finally {
        await save(j);
        unlock();
      }
      return { operation: j.id, before, outcome: j.outcome, actions, errors: j.errors };
    },
    async recover() {
      const results: RecoverResult[] = [];
      for (const j of journals()) {
        const result = await takeOver(j);
        if (result) results.push(result);
      }
      return results;
    },
    /** The model ends everything by waiting, as the coordinator once did: it has nothing to acknowledge, and recovers. */
    async acknowledge(name) {
      const j = journals().find((x) => x.fork === name && (x.outcome === "running" || x.outcome === "attention"));
      const result = j && await takeOver(j);
      if (!result) throw new UsageError(`fork ${name} has nothing to acknowledge`);
      return result;
    },
    async list() { return journals(); },
    async status(name) {
      const j = journals().filter((x) => x.fork === name).sort((a, b) => a.startedAt.localeCompare(b.startedAt)).at(-1);
      if (!j) throw new UsageError(`no fork ${name}`);
      const members = await all(j.group.members.map(async (m) => {
        const id = j.owned.find((o) => o.key === `machine-${m.name}` && o.state === "made")?.id ?? null;
        const view = id ? await one((c) => cloud.machine(id, c)).catch(() => null) : null;
        return { name: m.name, machine: id, phase: view?.phase ?? ("missing" as const), ready: view?.phase === "running" };
      }));
      return { operation: j.id, group: j.group.name, fork: j.fork, outcome: j.outcome, state: j.state, members };
    },
  };
}
