/** The way forward: from running originals to a checked fork. docs/coordinator-contract.md has the states and invariants. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GuestServiceStatus } from "../../agent/interface.ts";
import * as agents from "./agent.ts";
import { SERVICE, shown, type Operation } from "./operation.ts";
import { assign, isPrivate, ranges } from "./plan.ts";
import { Cancelled, sleep } from "./scope.ts";
import { CloudError, type BranchMember, type ForkRequest, type Group, type MachineView, type Member, type PointView, type ReadyFork, type Rearm, type Timings } from "./types.ts";

/** What stands in the way of this machine being a member; undefined if nothing does. */
export function unfit(view: MachineView, network?: string): string | undefined {
  const net = view.nets[0];
  if (view.phase !== "running" || view.wanted !== "running") return `it is ${view.phase}${view.wanted === view.phase ? "" : `, wanted ${view.wanted}`}, not running`;
  if (!net || view.nets.length !== 1) return `it has ${view.nets.length} network devices, not one`;
  if (network !== undefined && net.network !== network) return "it is not on the group's network";
  if (!isPrivate(net.ip)) return "its address is not a private IPv4 address";
  if (!view.services.includes(SERVICE)) return `the guest service ${SERVICE} is not attached`;
  if (view.blocks.filter((b) => b.boot).length !== 1) return "it has no single boot disk";
  return undefined;
}

const diskKey = (member: string, block: string) => `disk-${member}-${block}`;
const seen = (views: Map<string, MachineView>) => Object.fromEntries([...views].map(([name, { id, phase, wanted }]) => [name, { id, phase, wanted }]));

export async function groupViews(op: Operation, group: Group, stops: readonly AbortSignal[], until: number): Promise<Map<string, MachineView>> {
  const views = await op.all(group.members, stops, (m, s) => op.original(m, until, s));
  return new Map(group.members.map((m, i) => [m.name, views[i]!]));
}

export class Fork {
  readonly op: Operation;
  readonly request: ForkRequest;
  readonly pool: string;
  readonly stop: AbortSignal;
  readonly rearms: Rearm[] = [];
  readonly #views: Record<string, unknown> = {};
  readonly #machines: Record<string, unknown> = {};
  /** Of each fork's agent: the counts of the three reports by which it was taken to be working. */
  readonly #sequences: Record<string, readonly number[]> = {};
  #connections: Record<string, number> = {};
  #gatedFrom: number | null = null;
  readonly #pausedByMember: Record<string, number> = {};
  readonly #times: { gated: number | null; paused: number | null; captured: number | null; active: number | null; healthy: number | null } =
    { gated: null, paused: null, captured: null, active: null, healthy: null };

  constructor(op: Operation, request: ForkRequest, pool: string, stop: AbortSignal) {
    this.op = op;
    this.request = request;
    this.pool = pool;
    this.stop = stop;
  }

  #check(): void {
    if (this.stop.aborted) throw new Cancelled("cancelled");
  }
  #in(ms: number): number {
    return performance.now() + ms;
  }
  get #members(): readonly Member[] {
    return this.op.journal.group.members;
  }
  #address(name: string): { old: string; new: string } {
    return this.op.journal.members.find((m) => m.name === name)!;
  }

  async run(): Promise<void> {
    const { op } = this, j = op.journal, limits = op.limits;
    const originals = await this.#plan();
    const generation = await this.#arm();
    this.#check();
    if (performance.now() - this.#gatedFrom! > limits.armToPause) throw new Error("arming took too long to capture before the guests' watchdog");

    // From here until the release nothing is done that does not have to be.
    const held = AbortSignal.timeout(limits.held); // shorter than the requests' own timers only in name: each of those keeps the process alive
    const points = await this.#capture([this.stop, held], this.#in(limits.held));
    await this.#resume(generation);
    await op.enter("releasing");
    await this.#release(generation);
    this.#times.gated = Math.round(performance.now() - this.#gatedFrom!);
    await op.enter("released");
    this.#keep();

    const network = j.network!.id!;
    await this.#create(originals, points, network);
    await this.#activate(generation);
    this.#keep();
    this.#times.active = op.elapsed();
    if (this.request.check) {
      await op.enter("checking");
      await this.#ask(this.request.check, network);
    }
    this.#check();
    this.#times.healthy = op.elapsed();
  }

  // ------------------------------------------------------------ before the pause

  async #plan(): Promise<Map<string, MachineView>> {
    const { op } = this, { cloud } = op, j = op.journal, until = this.#in(op.limits.request * 2);
    const originals = await groupViews(op, j.group, [this.stop], until);
    for (const m of this.#members) {
      const why = unfit(originals.get(m.name)!, j.group.network);
      if (why) throw new Error(`${m.name}: ${why}`);
    }
    // Before anything is paused: member "a" with a disk "b-boot" and member "a-b" with "boot" could not be told apart.
    const disks = this.#members.flatMap((m) => originals.get(m.name)!.blocks.map((b) => diskKey(m.name, b.name))), twice = disks.find((key, i) => disks.indexOf(key) !== i);
    if (twice !== undefined) throw new Error(`two disks of the group would both be called ${twice}; name a member otherwise`);
    await op.all(this.#members, [this.stop], async (m, stops) => {
      const view = await op.status(m.name, m.machine, undefined, until, stops);
      if (!view.configured) throw new Error(`${m.name}: Virtax has not configured the agent yet`);
      if (view.restore_hook_seen) throw new Error(`${m.name} is itself a fork; forks of forks are not supported`);
      if (view.worker === "running") throw new Error(`${m.name}: generation ${view.generation} is still running; wait for its watchdog or run parallax recover`);
    });
    const [networks, machines] = await Promise.all([
      op.read("read networks", {}, until, [this.stop], (call) => cloud.networks(call)),
      op.read("read machines", {}, until, [this.stop], (call) => cloud.machines(call)),
    ]);
    const known = networks.flatMap((n) => (n.range === undefined ? [] : [n.range])), used = machines.flatMap((m) => m.nets.map((n) => n.ip));
    let tries = 0;
    for (const range of ranges(this.pool, known, used)) {
      if ((tries += 1) > 20) break;
      j.network = { range, id: null };
      try {
        // Each range is a request of its own, with a key of its own, also after a clear no.
        const [id] = await op.make("network", [{ key: tries === 1 ? "network" : `network-${tries}`, about: {}, item: range }], op.limits.request, [this.stop], (item, mark, call) => cloud.createNetwork(item, mark, call), (made) => made);
        j.network = { range, id: id! };
        j.members = assign(range, this.#members.map((m) => ({ name: m.name, ip: originals.get(m.name)!.nets[0]!.ip })));
        await op.enter("network-ready");
        return originals;
      } catch (error) {
        if (!(error instanceof CloudError) || error.kind !== "refused" || !["range-taken", "address-taken"].includes(error.code)) throw error;
      }
    }
    throw new Error(`no free range for the fork in ${this.pool}`);
  }

  /** Every gate shut and every connection known at both ends. Answers the generation. */
  async #arm(): Promise<string> {
    const { op } = this, { cloud, limits } = op, j = op.journal;
    for (let n = 1; ; n += 1) {
      const id = `${j.id}-${n}`;
      const bytes = new Map(this.#members.map((m) => [m.name, agents.armBytes(id, m.name, j.members, limits.watchdog)]));
      j.generations.push({ id, arm: Object.fromEntries([...bytes].map(([name, b]) => [name, Buffer.from(b).toString("base64")])), state: "arming" });
      this.#check();
      await op.enter("arming");
      this.#gatedFrom = performance.now();
      const until = this.#in(limits.armed);
      const views = await op.all(this.#members, [this.stop], async (m, stops) => {
        const about = { member: m.name, id: m.machine }, { old } = this.#address(m.name);
        let view = await op.claim("arm", about, Math.min(limits.request, limits.armed), stops, (call) => agents.arm(cloud, m.machine, bytes.get(m.name)!, call), { what: "arm", member: m.name, generation: id });
        while (!agents.armed(view, id, old)) {
          if (agents.over(view)) throw new Error(`${m.name} could not be armed: ${agents.describe(view)}`);
          if (performance.now() >= until) throw new Error(`${m.name} was not armed in time: ${agents.describe(view)}`);
          await sleep(limits.poll, ...stops);
          view = await op.status(m.name, m.machine, id, until, stops);
        }
        return view;
      });
      const armed = Object.fromEntries(this.#members.map((m, i) => [m.name, views[i]!]));
      this.#views[`armed-${n}`] = armed;
      const seen = agents.compare(armed);
      if ("connections" in seen) {
        this.#connections = seen.connections;
        await op.enter("armed");
        return id;
      }
      if ("wrong" in seen) throw new Error(`the connections do not match: ${seen.wrong}`);
      if (this.rearms.length >= limits.rearms) throw new Error(`connections were still opening after ${this.rearms.length} re-arms: ${JSON.stringify(seen.opening)}`);

      // The one reason to try again. The originals must be as before first, and the connection gets time to finish opening.
      op.tell("note", "re-arm", { detail: JSON.stringify(seen.opening) });
      await this.#release(id);
      const originals = await groupViews(op, j.group, [this.stop], this.#in(limits.request));
      for (const m of this.#members) if (shown(originals.get(m.name)!) !== "running") throw new Error(`${m.name} is ${shown(originals.get(m.name)!)}, not running, before a re-arm`);
      await op.save();
      await sleep(Math.min(1_500, limits.armed / 4), this.stop);
      this.#check();
      this.rearms.push({ generation: id, reason: "connection-opening", states: seen.opening });
    }
  }

  async #release(generation: string): Promise<void> {
    const { op } = this, until = this.#in(op.limits.request);
    await op.all(this.#members, [this.stop], async (m, stops) => {
      const about = { member: m.name, id: m.machine };
      let view = await op.ask("release", about, op.limits.request, stops, (call) => agents.release(op.cloud, m.machine, generation, call));
      while (!agents.released(view, generation)) {
        if (view.worker !== "running") throw new Error(`${m.name} was not released as it should: ${agents.describe(view)}, exit code ${view.exit_code}`);
        if (performance.now() >= until) throw new Error(`${m.name} was not released in time: ${agents.describe(view)}`);
        await sleep(op.limits.poll, ...stops);
        view = await op.status(m.name, m.machine, generation, until, stops);
      }
      (this.#views[`released-${generation}`] ??= {} as Record<string, GuestServiceStatus>);
      (this.#views[`released-${generation}`] as Record<string, GuestServiceStatus>)[m.name] = view;
    });
    op.journal.generations.find((g) => g.id === generation)!.state = "released";
  }

  // ------------------------------------------------------------ the pause

  /**
   * Reads each original until it is in this phase and meant to stay there. The answer to a pause or a resume says only that the cluster took the request.
   * Answers the reading of each that showed it.
   */
  async #arrive(phase: "paused" | "running", stops: readonly AbortSignal[], until: number, arrived?: (member: string) => void): Promise<Map<string, MachineView>> {
    const { op } = this, asked = phase === "paused" ? "pause" : "resume";
    const views = await op.all(this.#members, stops, async (m, s) => {
      for (;;) {
        const view = await op.original(m, until, s);
        if (view.phase === phase && view.wanted === phase) {
          arrived?.(m.name);
          return view;
        }
        // Its pause was taken, and it is meant to run: somebody else resumed it. The barrier is broken, whether or not it is paused again by whoever that was.
        if (phase === "paused" && view.wanted === "running") throw new Error(`${m.name} is ${shown(view)} after its pause: somebody else resumed it`);
        if (performance.now() >= until) throw new Error(`${m.name} is ${shown(view)} after its ${asked}, and not ${phase} in time`);
        await sleep(op.limits.poll, ...s);
        this.#check();
        if (s.some((signal) => signal.aborted)) throw new Error(`${m.name} is ${shown(view)} after its ${asked}; the wait for it was given up`);
      }
    });
    return new Map(this.#members.map((m, i) => [m.name, views[i]!]));
  }

  /** `end`: until when the originals may be held. A pause or a capture that is begun is not given up before its answer; so none is begun that could outlast it. */
  async #capture(stops: readonly AbortSignal[], end: number): Promise<Map<string, PointView>> {
    const { op } = this, { cloud, limits } = op, j = op.journal, left = () => Math.min(limits.request, end - performance.now());
    j.pauseAsked = true;
    try {
      await op.enter("pausing");
    } catch (error) {
      j.pauseAsked = false; // none was
      throw error;
    }
    this.#check();
    this.#pauseFrom = performance.now();
    await op.all(this.#members, stops, async (m, s) => {
      this.#pauseAt.set(m.name, performance.now());
      await op.pause(m, left(), s);
    });
    // Which pauses the cluster took is all that makes a paused original this operation's to resume: on disk before anything else is done.
    await op.save();
    // Only now, after the last answer: each is read until it is paused.
    const paused = await this.#arrive("paused", stops, Math.min(end, this.#in(limits.request)));
    this.#machines["paused"] = seen(paused);
    await op.enter("paused");

    await op.enter("capturing");
    const from = performance.now();
    const points = await op.make("point", this.#members.map((m) => ({ key: `point-${m.name}`, about: { member: m.name }, item: m.machine })), left(), stops,
      (machine, mark, call) => cloud.capture(machine, mark, call), (made) => made.id);
    const ready = await op.all(this.#members.map((m, i) => ({ m, id: points[i]!.id })), stops, async ({ m, id }, s) => {
      const point = await op.read("point ready", { member: m.name, id }, end, s, (call) => cloud.pointReady(id, call), (p) => `${p.ready ? "ready" : "not ready"}, of ${p.of}`);
      if (!point.ready || point.of !== m.machine) throw new Error(`the point of ${m.name} is not ready, or of another machine`);
      return point;
    });
    this.#times.captured = Math.round(performance.now() - from);
    await op.enter("captured");
    return new Map(this.#members.map((m, i) => [m.name, ready[i]!]));
  }
  #pauseFrom = 0;
  readonly #pauseAt = new Map<string, number>();

  async #resume(generation: string): Promise<void> {
    const { op } = this, { limits } = op, j = op.journal;
    this.#check();
    op.begin("resuming"); // on disk with the end of the claims to the pauses, in one writing: the originals wait for it
    await op.resume(this.#members, limits.request, [this.stop]);
    // Each is read until it runs: from when its pause was asked until then is the longest it can have been paused.
    const until = this.#in(limits.request);
    const running = await this.#arrive("running", [this.stop], until, (name) => (this.#pausedByMember[name] = Math.round(performance.now() - this.#pauseAt.get(name)!)));
    this.#times.paused = Math.round(performance.now() - this.#pauseFrom);
    this.#machines["resumed"] = seen(running);
    // Still armed now, so armed at the capture.
    const views = await op.all(this.#members, [this.stop], (m, stops) => op.status(m.name, m.machine, generation, until, stops));
    this.#views["resumed"] = Object.fromEntries(this.#members.map((m, i) => [m.name, views[i]!]));
    this.#members.forEach((m, i) => {
      if (!agents.armed(views[i]!, generation, this.#address(m.name).old)) throw new Error(`the capture cannot be used: after it ${m.name} was not armed any more: ${agents.describe(views[i]!)}`);
    });
    j.pauseAsked = false;
    await op.enter("resumed");
  }

  // ------------------------------------------------------------ the fork

  async #create(originals: Map<string, MachineView>, points: Map<string, PointView>, network: string): Promise<void> {
    const { op } = this, { cloud, limits } = op, until = this.#in(limits.create), stops = [this.stop];
    this.#check();
    await op.enter("copying");
    const wanted = this.#members.flatMap((m) => originals.get(m.name)!.blocks.map((b) => {
      const disk = points.get(m.name)!.disks[b.name];
      if (disk === undefined) throw new Error(`the point of ${m.name} has no disk ${b.name}`);
      return { m, b, disk };
    }));
    const copies = await op.make("disk", wanted.map((w) => ({ key: diskKey(w.m.name, w.b.name), about: { member: w.m.name }, item: w.disk })), limits.request, stops,
      (disk, mark, call) => cloud.copyDisk(disk, mark, call), (made) => made);
    await op.all(wanted.map((w, i) => ({ ...w, copy: copies[i]! })), stops, ({ m, copy }, s) => op.read("disk ready", { member: m.name, id: copy }, until, s, (call) => cloud.diskReady(copy, call)));

    this.#check();
    await op.enter("creating");
    // All that has only to be read for it is read before: it can be given up, and leaves nothing in doubt.
    const prepared = await op.all(this.#members, stops, (m, s) => op.read("prepare fork", { member: m.name }, until, s, (call) => {
      const own = wanted.flatMap((w, i) => (w.m === m ? [{ name: w.b.name, disk: copies[i]!, boot: w.b.boot, ...(w.b.mountAt === undefined ? {} : { mountAt: w.b.mountAt }) }] : []));
      const net = originals.get(m.name)!.nets[0]!;
      return cloud.prepareFork({
        point: points.get(m.name)!.id, bootDisk: own.find((b) => b.boot)!.disk,
        blocks: own.filter((b) => !b.boot).map(({ boot: _boot, ...b }) => b),
        nets: [{ name: net.name, network, ip: this.#address(m.name).new, names: net.names, egress: false }],
      }, call);
    }));
    const forks = await op.make("machine", this.#members.map((m, i) => ({ key: `machine-${m.name}`, about: { member: m.name }, item: prepared[i]! })), limits.request, stops,
      (fork, mark, call) => cloud.createFork(fork, mark, call), (made) => made);
    await op.all(this.#members.map((m, i) => ({ m, id: forks[i]! })), stops, async ({ m, id }, s) => {
      const about = { member: m.name, id };
      await op.read("running", about, until, s, (call) => cloud.running(id, call));
      const view = await op.read("read fork", about, until, s, (call) => cloud.machine(id, call), shown);
      const net = view.nets[0], was = originals.get(m.name)!.nets[0]!;
      if (view.phase !== "running" || view.nets.length !== 1 || !net || net.network !== network || net.ip !== this.#address(m.name).new || net.egress !== false ||
        [...net.names].sort().join() !== [...was.names].sort().join() || !view.services.includes(SERVICE)) throw new Error(`the fork of ${m.name} is not as it was asked for: ${JSON.stringify(net)}`);
    });
  }

  async #activate(generation: string): Promise<void> {
    const { op } = this, { limits } = op, until = this.#in(limits.activate);
    this.#check();
    await op.enter("activating");
    const views = await op.all(this.#members, [this.stop], async (m, stops) => {
      const machine = op.machineOf(m.name)!, address = this.#address(m.name).new;
      let readings: number[] = [], last: GuestServiceStatus | undefined;
      while (performance.now() < until) {
        let view: GuestServiceStatus;
        try {
          view = last = await op.status(m.name, machine, generation, until, stops);
        } catch (error) {
          // Out of time in the middle of a read: what was seen before says more.
          if (last !== undefined && performance.now() + limits.poll >= until && !stops.some((s) => s.aborted)) break;
          throw error;
        }
        if (view.worker !== "running" || view.status?.phase === "failed" || view.status?.phase === "expired") throw new Error(`the agent of the fork of ${m.name} failed: ${agents.describe(view)}`);
        if (!agents.active(view, generation, address)) readings = [];
        else if (view.status!.sequence > (readings.at(-1) ?? -1)) {
          // One good answer is not a fork that works: the worker's reports must go on. Which three they were is kept, for whoever judges later.
          readings.push(view.status!.sequence);
          if (readings.length === 3) {
            this.#sequences[m.name] = readings;
            return view;
          }
        }
        await sleep(limits.poll, ...stops);
        if (stops.some((s) => s.aborted)) throw new Cancelled("cancelled");
      }
      throw new Error(`the fork of ${m.name} is not active with an advancing sequence in time: ${last ? `generation ${last.generation}, ${agents.describe(last)}` : "no answer"}`);
    });
    this.#views["active"] = Object.fromEntries(this.#members.map((m, i) => [m.name, views[i]!]));
  }

  async #ask(check: NonNullable<ForkRequest["check"]>, network: string): Promise<void> {
    const { op } = this, j = op.journal;
    const fork: ReadyFork = { operation: j.id, group: j.group.name, fork: j.fork, network, members: this.members() };
    let cancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => (cancel = () => reject(new Cancelled("cancelled"))));
    cancelled.catch(() => {});
    this.stop.addEventListener("abort", cancel, { once: true });
    try {
      this.#check();
      const working = Promise.resolve(check(fork, { signal: this.stop }));
      working.catch(() => {});
      const result = await Promise.race([working, cancelled]);
      // What it answered, and its own words: a judge of the records has only this of it.
      op.tell("note", "check", { detail: `${result.ok ? "passed" : "failed"}: ${result.detail}` });
      if (!result.ok) throw new Error(`the check failed: ${result.detail}`);
    } finally {
      this.stop.removeEventListener("abort", cancel);
    }
  }

  // ------------------------------------------------------------ results

  /** The agents' answers, for whoever judges later. */
  #keep(): void {
    try {
      writeFileSync(join(this.op.store.evidence(this.op.journal.id), "agents.json"), JSON.stringify({ version: 1, ...this.#views, machines: this.#machines, sequences: this.#sequences }, null, 1) + "\n", { mode: 0o600 });
    } catch (error) {
      this.op.lost("agents.json", error);
    }
  }

  members(): BranchMember[] {
    return this.op.journal.members.map(({ name, old, new: fresh }) => ({
      name, original: this.#members.find((m) => m.name === name)!.machine, fork: this.op.machineOf(name) ?? "", old, new: fresh, connections: this.#connections[name] ?? 0,
    }));
  }

  timings(): Timings {
    return { total: this.op.elapsed(), ...this.#times, pausedByMember: this.#pausedByMember };
  }
}
