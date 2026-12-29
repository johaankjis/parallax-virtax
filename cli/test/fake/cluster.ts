// An in-memory cluster behind the coordinator's `Cloud`.
import { setTimeout as sleep } from "node:timers/promises";
import { CloudError } from "../../src/types.ts";
import type { BlockView, Call, Cloud, ExecResult, Item, Kind, MachinePhase, MachineView, Mark, NetView, NewFork, PreparedFork, PointView } from "../../src/types.ts";
import { AgentError, BEHAVIOUR, SimAgent } from "./agent.ts";
import type { AgentImage, Behaviour, Connection } from "./agent.ts";
import type { Fault } from "./faults.ts";

export interface Timing { latency: number; pauseMs: number; pointMs: number; diskMs: number; forkMs: number }
export const TIMING: Timing = { latency: 1, pauseMs: 2, pointMs: 8, diskMs: 3, forkMs: 4 };

interface Thing { id: string; name: string; tags: string[]; labels: Record<string, string>; born: number }
export interface Machine extends Thing {
  phase: MachinePhase; wanted: MachinePhase; nets: NetView[]; blocks: BlockView[]; services: string[];
  agent: SimAgent; ran: number; since: number | null;
}
export interface Point extends Thing { of: string; readyAt: number; failed: boolean; disks: Record<string, string>; mounts: BlockView[]; agent: AgentImage; services: string[] }
export interface Disk extends Thing { frozen: boolean; readyAt: number; point?: string }
export interface Network extends Thing { range?: string }

/** One request, as the cluster saw it. `start` and `end` are positions in one common order. */
export interface Request {
  readonly method: string;
  /** The member it concerns, or "-". */
  readonly member: string;
  readonly occurrence: number;
  readonly index: number;
  readonly target: string;
  /** The mark, fork or agent request given. */
  readonly args: unknown;
  readonly start: number;
  end: number | null;
  /** The answer, only if the caller got it. */
  answer?: unknown;
  ok: boolean;
  /** The caller was told a clear no: nothing was changed. Neither this nor `ok`: the caller has no answer. */
  no?: boolean;
  /** With a clear no, what it said: the cluster's code, such as `wrong-phase`. */
  code?: string;
  /** Asked by a coordinator whose caller gave its word that nobody else pauses these machines (`Setup.exclusive`). */
  readonly exclusive?: boolean;
  /** Asked by one whose caller said that whatever has its marks is its own (`Setup.adopt`). */
  readonly adopt?: boolean;
  /** At the start: the target's tags, and every original's phase. */
  readonly tags: readonly string[];
  readonly originals: Readonly<Record<string, MachinePhase>>;
}

const MAKING = new Set(["createNetwork", "capture", "copyDisk", "createFork"]);
export const MUTATING = new Set([...MAKING, "pause", "resume", "stop", "removeMachine", "removeDisk", "removePoint", "removeNetwork", "agent.Arm", "agent.Release", "exec"]);

const refused = (code: string, message = code) => new CloudError("refused", code, message);
const missing = (what: string) => new CloudError("missing", `no-such-${what}`, `no such ${what}`);
const gaveUp = () => new CloudError("unknown", "timed-out", "no answer");
export const num = (ip: string) => ip.split(".").reduce((all, part) => all * 256 + Number(part), 0);
export function block(range: string): [number, number] {
  const [ip = "", bits = "32"] = range.split("/");
  const size = 2 ** (32 - Number(bits));
  const first = Math.floor(num(ip) / size) * size;
  return [first, first + size - 1];
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(gaveUp());
    else signal.addEventListener("abort", () => reject(gaveUp()), { once: true });
  });
}

/** Applies a request's effect; the answer is there once the returned function gives something. */
type Apply<T> = () => () => T | undefined;
const now = <T>(value: T) => () => value;

export class FakeCluster implements Cloud {
  readonly machinesById = new Map<string, Machine>();
  readonly points = new Map<string, Point>();
  readonly disks = new Map<string, Disk>();
  readonly nets = new Map<string, Network>();
  /** Originals: machine ID to member name. */
  readonly originals = new Map<string, string>();
  readonly log: Request[] = [];
  readonly timing: Timing;
  behaviour: Behaviour;
  connections: Connection[] = [];
  /** Member name to what differs in its agent's behaviour; `fork:MEMBER` for its fork. */
  agents: Record<string, Partial<Behaviour>> = {};
  faults: Fault[] = [];
  /** Called as a request starts, before anything of it happens, and as it ends. */
  readonly onStart: ((request: Request) => void)[] = [];
  readonly onEnd: ((request: Request) => void)[] = [];
  private ids = 0;
  private tick = 0;
  private readonly seen = new Map<string, number>();
  private outageUntil = 0;
  private readonly pending = new Set<Promise<void>>();
  private readonly removed: (Item & { at: number })[] = [];

  constructor(timing: Partial<Timing> = {}, behaviour: Partial<Behaviour> = {}) {
    this.timing = { ...TIMING, ...timing };
    this.behaviour = { ...BEHAVIOUR, ...behaviour };
  }

  // ------------------------------------------------------------ making things, for tests and for requests

  private thing(prefix: string, name: string, tags: readonly string[] = [], labels: Readonly<Record<string, string>> = {}): Thing {
    return { id: `${prefix}_${++this.ids}`, name, tags: [...tags], labels: { ...labels }, born: performance.now() };
  }
  addNetwork(name: string, range?: string, tags?: string[], labels?: Record<string, string>): Network {
    const net: Network = { ...this.thing("net", name, tags, labels), ...(range ? { range } : {}) };
    this.nets.set(net.id, net);
    return net;
  }
  addDisk(name: string, tags?: string[], labels?: Record<string, string>): Disk {
    const disk: Disk = { ...this.thing("dsk", name, tags, labels), frozen: false, readyAt: 0 };
    this.disks.set(disk.id, disk);
    return disk;
  }
  private blank(thing: Thing, member: string, services: string[]): Machine {
    const machine = { ...thing, phase: "running" as MachinePhase, wanted: "running" as MachinePhase, nets: [] as NetView[], blocks: [] as BlockView[], services, ran: 0, since: performance.now() } as Machine;
    const behaviour = { ...this.behaviour };
    // Looked up at each use, so a test may change an agent's behaviour at any time.
    const live = new Proxy(behaviour, { get: (base, key: keyof Behaviour) => this.agents[member]?.[key] ?? base[key] });
    machine.agent = new SimAgent(services.includes("parallax-agent") ? machine.id : null,
      { clock: () => this.clock(machine), address: () => machine.nets[0]?.ip ?? "" }, this.connections, live);
    this.machinesById.set(machine.id, machine);
    return machine;
  }
  addMachine(name: string, options: { network?: Network; ip?: string; data?: boolean; services?: string[]; tags?: string[]; labels?: Record<string, string>; member?: string } = {}): Machine {
    const machine = this.blank(this.thing("mch", name, options.tags, options.labels), options.member ?? name, options.services ?? []);
    machine.blocks.push({ name: "boot", disk: this.addDisk(`${name}-boot`).id, boot: true });
    if (options.data) machine.blocks.push({ name: "data", disk: this.addDisk(`${name}-data`).id, boot: false, mountAt: "/data" });
    if (options.network && options.ip) machine.nets.push({ name: "eth0", network: options.network.id, ip: options.ip, names: [name], egress: true });
    return machine;
  }
  addPoint(of: Machine, name: string, tags?: string[], labels?: Record<string, string>): Point {
    const point: Point = { ...this.thing("pnt", name, tags, labels), of: of.id, readyAt: 0, failed: false, disks: {}, mounts: structuredClone(of.blocks), agent: of.agent.image(), services: [...of.services] };
    for (const used of of.blocks) {
      const source = this.disks.get(used.disk);
      const frozen: Disk = { ...this.thing("dsk", `${name}-${used.name}`, source?.tags, source?.labels), frozen: true, readyAt: performance.now() + this.timing.pointMs, point: point.id };
      this.disks.set(frozen.id, frozen);
      point.disks[used.name] = frozen.id;
    }
    this.points.set(point.id, point);
    return point;
  }

  private clock(m: Machine): number {
    return m.ran + (m.since === null ? 0 : performance.now() - m.since);
  }
  private setPhase(m: Machine, phase: MachinePhase): void {
    m.ran = this.clock(m);
    m.phase = phase;
    m.since = phase === "running" ? performance.now() : null;
  }
  private later(ms: number, work: () => void): void {
    const done = sleep(ms).then(work);
    this.pending.add(done);
    void done.finally(() => this.pending.delete(done));
  }
  /** Waits until nothing is still on its way. */
  async quiesce(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  /** Somebody else's pause or resume. It changes the machine as a request would, and no log says who asked: as on a real cluster. */
  byAnother(what: "pause" | "resume", id: string): void {
    const m = this.machineOr(id), phase = what === "pause" ? "paused" : "running";
    m.wanted = phase;
    this.setPhase(m, phase);
  }

  // ------------------------------------------------------------ views

  view(m: Machine): MachineView {
    return structuredClone({ id: m.id, name: m.name, phase: m.phase, wanted: m.wanted, nets: m.nets, blocks: m.blocks, services: m.services, tags: m.tags, labels: m.labels });
  }
  private pointView(p: Point): PointView {
    return structuredClone({ id: p.id, of: p.of, ready: !p.failed && performance.now() >= p.readyAt, disks: p.disks, tags: p.tags, labels: p.labels });
  }
  items(tag?: string): Item[] {
    // With where it is, as the real cluster says it: a machine's networks, the machine of a point, a network's range.
    const where = (kind: Kind, t: Thing): Partial<Item> => (kind === "machine" ? { nets: (t as Machine).nets.map((n) => n.network) } : kind === "point" ? { of: (t as Point).of }
      : kind === "network" && (t as Network).range !== undefined ? { range: (t as Network).range! } : {});
    const of = (kind: Kind, map: ReadonlyMap<string, Thing>) => [...map.values()].filter((t) => !tag || t.tags.includes(tag))
      .map((t): Item => ({ kind, id: t.id, name: t.name, tags: [...t.tags], labels: { ...t.labels }, ...where(kind, t) }));
    return [...of("network", this.nets), ...of("disk", this.disks), ...of("point", this.points), ...of("machine", this.machinesById)];
  }
  private remove(kind: Kind, map: Map<string, Thing>, id: string): void {
    const t = map.get(id);
    if (!t) return;
    this.removed.push({ kind, id, name: t.name, tags: t.tags, labels: t.labels, at: performance.now() });
    map.delete(id);
  }

  // ------------------------------------------------------------ requests

  private memberOf(target: string, args: unknown): string {
    const key = (args as { key?: string } | undefined)?.key ?? (args as { mark?: Mark } | undefined)?.mark?.key
      ?? this.thingOf(target)?.labels["parallax-key"];
    const marked = key?.match(/^(?:point|disk|machine)-([^-]+)/)?.[1];
    return this.originals.get(target) ?? marked ?? "-";
  }
  private thingOf(id: string): Thing | undefined {
    return this.machinesById.get(id) ?? this.disks.get(id) ?? this.points.get(id) ?? this.nets.get(id);
  }

  private async request<T>(method: string, target: string, args: unknown, call: Call, apply: Apply<T>, lagged?: (ms: number) => T): Promise<T> {
    const member = this.memberOf(target, args);
    const occurrence = (this.seen.get(`${method} ${member}`) ?? 0) + 1;
    this.seen.set(`${method} ${member}`, occurrence);
    const request: Request = {
      method, member, occurrence, index: this.log.length, target, args, start: ++this.tick, end: null, ok: false,
      ...((call as { exclusive?: boolean }).exclusive ? { exclusive: true } : {}), ...((call as { adopt?: boolean }).adopt ? { adopt: true } : {}),
      tags: [...(this.thingOf(target)?.tags ?? [])],
      originals: Object.fromEntries([...this.originals].map(([id, name]) => [name, this.machinesById.get(id)?.phase ?? "stopped"])),
    };
    this.log.push(request);
    for (const hook of this.onStart) hook(request);
    try {
      if (call.signal.aborted) throw gaveUp();
      const fault = this.faults.find((f) => f.hits(request));
      if (fault?.kind === "outage") this.outageUntil = performance.now() + fault.ms;
      if (performance.now() < this.outageUntil) {
        await sleep(this.timing.latency);
        throw new CloudError("unknown", "unreachable", "the control plane cannot be reached");
      }
      const run = async (): Promise<T> => {
        const answer = apply();
        for (;;) {
          const value = answer();
          if (value !== undefined) return value;
          if (call.signal.aborted) throw gaveUp();
          await sleep(1);
        }
      };
      // The request arrives and nobody hears of it. A request to an agent does what it does when its answer is first asked for: that has to happen too.
      const land = () => void apply()();
      let value: T;
      await sleep(this.timing.latency);
      if (call.signal.aborted) throw gaveUp();
      switch (fault?.kind) {
        case "refused": throw refused("injected");
        case "lost-before": throw new CloudError("unknown", "connection-lost", "lost before it arrived");
        case "lost-after": land(); throw new CloudError("unknown", "connection-lost", "the answer was lost");
        case "never": return await aborted(call.signal);
        case "late":
          return await aborted(call.signal).catch((error: unknown) => {
            this.later(fault.ms, () => { try { land(); } catch { /* refused when it arrived */ } });
            throw error;
          });
        case "slow": await sleep(fault.ms); value = await run(); break;
        case "duplicate": value = await run(); if (Array.isArray(value)) value = [...value, ...value] as T; break;
        case "lag": value = lagged ? lagged(fault.ms) : await run(); break;
        default: value = await run();
      }
      if (call.signal.aborted) throw gaveUp();
      request.ok = true;
      request.answer = value;
      return value;
    } catch (error) {
      if (error instanceof CloudError && error.kind !== "unknown") Object.assign(request, { no: true, code: error.code });
      throw error;
    } finally {
      request.end = ++this.tick;
      for (const hook of this.onEnd) hook(request);
    }
  }

  private machineOr(id: string): Machine {
    const m = this.machinesById.get(id);
    if (!m) throw missing("machine");
    return m;
  }

  version(call: Call) { return this.request("version", "", undefined, call, () => now({ build: "fake" })); }
  memoryInUse(call: Call) { return this.request("memoryInUse", "", undefined, call, () => now(1 << 30)); }
  machine(id: string, call: Call) { return this.request("machine", id, undefined, call, () => now(this.view(this.machineOr(id)))); }
  machines(call: Call) {
    const all = (before: number) => [...this.machinesById.values()].filter((m) => m.born <= before).map((m) => this.view(m));
    return this.request("machines", "", undefined, call, () => now(all(Infinity)), (ms) => all(performance.now() - ms));
  }
  networks(call: Call) {
    const all = (before: number) => [...this.nets.values()].filter((n) => n.born <= before).map((n) => ({ id: n.id, ...(n.range ? { range: n.range } : {}) }));
    return this.request("networks", "", undefined, call, () => now(all(Infinity)), (ms) => all(performance.now() - ms));
  }
  /** A lagging list leaves out what is new and still shows what was just removed. */
  list(call: Call, tag?: string) {
    return this.request<readonly Item[]>("list", "", { tag }, call, () => now(this.items(tag)), (ms) => {
      const since = performance.now() - ms;
      return [...this.items(tag).filter((i) => (this.thingOf(i.id)?.born ?? 0) <= since),
        ...this.removed.filter((r) => r.at > since && (!tag || r.tags.includes(tag))).map(({ at: _at, ...item }) => item)];
    });
  }

  item(kind: Kind, id: string, call: Call) {
    return this.request<Item>("item", id, { kind }, call, () => {
      const found = this.items().find((i) => i.kind === kind && i.id === id);
      if (!found) throw missing(kind);
      return now(found);
    });
  }

  async pause(id: string, call: Call) {
    await this.request("pause", id, undefined, call, () => {
      const m = this.machineOr(id);
      if (m.phase !== "running" || m.wanted !== "running") throw refused("wrong-phase");
      m.wanted = "paused";
      this.later(this.timing.pauseMs, () => { if (m.wanted === "paused") this.setPhase(m, "paused"); });
      // The answer says that the request was taken, as Virtax's does: the machine is paused a little later.
      return now(true);
    });
  }
  async resume(id: string, call: Call) {
    await this.request("resume", id, undefined, call, () => {
      const m = this.machineOr(id);
      if (m.phase !== "paused") throw refused("wrong-phase");
      m.wanted = "running";
      this.later(this.timing.pauseMs, () => { if (m.wanted === "running") this.setPhase(m, "running"); });
      return now(true);
    });
  }
  capture(id: string, mark: Mark, call: Call) {
    return this.request("capture", id, mark, call, () => {
      const m = this.machineOr(id);
      if (m.phase === "stopped") throw refused("wrong-phase");
      const point = this.addPoint(m, mark.name, [...m.tags, mark.tag], { ...m.labels, ...labels(mark) });
      point.readyAt = performance.now() + this.timing.pointMs;
      return now(this.pointView(point));
    });
  }
  pointReady(id: string, call: Call) {
    return this.request("pointReady", id, undefined, call, () => () => {
      const p = this.points.get(id);
      if (!p) throw missing("point");
      if (p.failed) throw refused("point-failed");
      return performance.now() >= p.readyAt ? this.pointView(p) : undefined;
    });
  }
  createNetwork(range: string, mark: Mark, call: Call) {
    return this.request("createNetwork", "", { ...mark, range }, call, () => {
      const [first, last] = block(range);
      const overlaps = [...this.nets.values()].some((n) => { if (!n.range) return false; const [a, b] = block(n.range); return a <= last && first <= b; });
      if (overlaps) throw refused("range-taken");
      return now(this.addNetwork(mark.name, range, [mark.tag], labels(mark)).id);
    });
  }
  copyDisk(id: string, mark: Mark, call: Call) {
    return this.request("copyDisk", id, mark, call, () => {
      const source = this.disks.get(id);
      if (!source) throw missing("disk");
      if (performance.now() < source.readyAt) throw refused("not-ready");
      const copy = this.addDisk(mark.name, [...source.tags, mark.tag], { ...source.labels, ...labels(mark) });
      copy.readyAt = performance.now() + this.timing.diskMs;
      return now(copy.id);
    });
  }
  async diskReady(id: string, call: Call) {
    await this.request("diskReady", id, undefined, call, () => () => {
      const d = this.disks.get(id);
      if (!d) throw missing("disk");
      return performance.now() >= d.readyAt ? true : undefined;
    });
  }
  prepareFork(fork: NewFork, call: Call) {
    return this.request<PreparedFork>("prepareFork", fork.point, fork, call, () => {
      if (!this.points.has(fork.point)) throw missing("point");
      return now({ fork, from: "prepared" });
    });
  }
  createFork({ fork, from }: PreparedFork, mark: Mark, call: Call) {
    return this.request("createFork", fork.point, { ...fork, mark }, call, () => {
      if (from !== "prepared") throw refused("not-prepared");
      const point = this.points.get(fork.point);
      if (!point) throw missing("point");
      if (point.failed) throw refused("point-failed");
      if (performance.now() < point.readyAt) throw refused("not-ready");
      const wanted = [{ name: "boot", disk: fork.bootDisk }, ...fork.blocks];
      for (const b of point.mounts) if (!wanted.some((w) => w.name === b.name)) throw refused("devices-do-not-line-up");
      for (const b of wanted) {
        const disk = this.disks.get(b.disk);
        if (!disk) throw missing("disk");
        if (disk.frozen) throw refused("disk-frozen");
        if ([...this.machinesById.values()].some((m) => m.blocks.some((u) => u.disk === b.disk))) throw refused("disk-in-use");
      }
      for (const net of fork.nets) {
        const network = this.nets.get(net.network);
        if (!network) throw missing("network");
        const [first, last] = block(network.range ?? "10.232.0.0/16");
        if (num(net.ip) < first + 2 || num(net.ip) >= last) throw refused("not-of-the-network");
        if ([...this.machinesById.values()].some((m) => m.nets.some((n) => n.ip === net.ip))) throw refused("address-taken");
      }
      const origin = this.machinesById.get(point.of);
      const member = mark.key.replace(/^machine-/, "");
      const m = this.blank(this.thing("mch", mark.name, [...point.tags.filter((t) => !t.startsWith("parallax-")), mark.tag], { ...origin?.labels, ...point.labels, ...labels(mark) }), `fork:${member}`, point.services);
      m.nets = structuredClone(fork.nets) as unknown as NetView[];
      m.blocks = wanted.map((b) => ({ ...b, boot: b.name === "boot" }));
      m.phase = "stopped";
      m.since = null;
      this.later(this.timing.forkMs, () => {
        if (m.wanted !== "running" || !this.machinesById.has(m.id)) return;
        m.ran = point.agent.time;
        m.phase = "running";
        m.since = performance.now();
        m.agent.adopt(point.agent);
      });
      return now(m.id);
    });
  }
  async running(id: string, call: Call) {
    await this.request("running", id, undefined, call, () => () => (this.machineOr(id).phase === "running" ? true : undefined));
  }
  async stop(id: string, call: Call) {
    await this.request("stop", id, undefined, call, () => {
      const m = this.machineOr(id);
      m.wanted = "stopped";
      this.setPhase(m, "stopped");
      return now(true);
    });
  }
  async removeMachine(id: string, call: Call) {
    await this.request("removeMachine", id, undefined, call, () => {
      const m = this.machineOr(id);
      if (m.phase !== "stopped" && m.phase !== "hibernated") throw refused("wrong-phase");
      this.remove("machine", this.machinesById, id);
      return now(true);
    });
  }
  async removeDisk(id: string, call: Call) {
    await this.request("removeDisk", id, undefined, call, () => {
      const d = this.disks.get(id);
      if (!d) throw missing("disk");
      if (d.point) throw refused("disk-held-by-point");
      if ([...this.machinesById.values()].some((m) => m.blocks.some((u) => u.disk === id))) throw refused("disk-in-use");
      this.remove("disk", this.disks, id);
      return now(true);
    });
  }
  async removePoint(id: string, call: Call) {
    await this.request("removePoint", id, undefined, call, () => {
      const p = this.points.get(id);
      if (!p) throw missing("point");
      for (const disk of Object.values(p.disks)) this.remove("disk", this.disks, disk);
      this.remove("point", this.points, id);
      return now(true);
    });
  }
  async removeNetwork(id: string, call: Call) {
    await this.request("removeNetwork", id, undefined, call, () => {
      if (!this.nets.has(id)) throw missing("network");
      if ([...this.machinesById.values()].some((m) => m.nets.some((n) => n.network === id))) throw refused("network-in-use");
      this.remove("network", this.nets, id);
      return now(true);
    });
  }
  agent(id: string, method: string, bytes: Uint8Array, call: Call) {
    const short = method.split("/").pop() ?? "";
    return this.request(`agent.${short}`, id, JSON.parse(new TextDecoder().decode(bytes)), call, () => {
      let answer: Uint8Array | undefined;
      return () => {
        if (answer) return answer;
        const m = this.machineOr(id);
        // A paused or stopped guest does not answer.
        if (m.phase !== "running") return undefined;
        if (!m.services.includes("parallax-agent")) throw missing("service");
        try {
          answer = m.agent.handle(short, bytes);
        } catch (error) {
          if (!(error instanceof AgentError)) throw error;
          throw new CloudError(error.code === "not_found" ? "missing" : "refused", error.code.replaceAll("_", "-"), error.message);
        }
        return answer;
      };
    });
  }
  exec(id: string, command: readonly string[], _options: unknown, call: Call): Promise<ExecResult> {
    return this.request("exec", id, command, call, () => { this.machineOr(id); return now({ code: 0, stdout: "", stderr: "" }); });
  }
  async close() {}
}

export const labels = (mark: Mark) => ({ "parallax-operation": mark.tag.replace(/^parallax-/, ""), "parallax-key": mark.key });
