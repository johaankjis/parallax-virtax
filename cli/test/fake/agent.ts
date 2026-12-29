// A simulated guest agent, after agent/src/service.rs. Time is the guest's own: it stands still while the machine does not run.
export interface Connection { readonly a: string; readonly aPort: number; readonly b: string; readonly bPort: number }

export interface Behaviour {
  armMs: number; releaseMs: number; activateMs: number; heartbeatMs: number;
  /** Milliseconds of guest time that one second of max_gate_seconds lasts. */
  secondMs: number;
  /** TCP states the agent reports as not established, at its nth Arm (from 1). */
  opening?: (arm: number) => Record<string, number>;
  /** Leaves its first connection out of the report of its nth Arm. */
  oneSided?: (arm: number) => boolean;
  /** A release asked while the worker starts ends it without a status, instead of after `armed`. */
  cancelAtStartup?: boolean;
  /** The worker ends at once, as it does without the capabilities it needs. */
  startFails?: boolean;
  /** In a fork: */
  activationFails?: boolean;
  stuckSequence?: boolean;
  noRestoreHook?: boolean;
  wrongAddress?: string;
}
export const BEHAVIOUR: Behaviour = { armMs: 2, releaseMs: 2, activateMs: 8, heartbeatMs: 4, secondMs: 1000 };

export type AgentCode = "invalid_argument" | "not_found" | "already_exists" | "failed_precondition";
export class AgentError extends Error {
  readonly code: AgentCode;
  constructor(code: AgentCode, message: string) { super(message); this.code = code; }
}

export interface Guest { clock(): number; address(): string }

interface Config { version: number; generation: string; self: string; members: { name: string; old: string; new: string }[]; max_gate_seconds?: number }
interface Gen {
  bytes: string; config: Config; start: number; arm: number;
  release?: number; expired?: number;
  /** Set in a fork: guest time of the restore, and the phase the capture took. */
  adopted?: { at: number; phase: Phase | null };
}
type Phase = "armed" | "released" | "expired" | "active" | "failed";
export interface AgentImage { configured: string | null; latest: string | null; gens: [string, Gen][]; time: number }

const word = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(s);
const name = (s: string) => {
  if (s === "." || s === ".." || !word(s)) throw new AgentError("invalid_argument", "invalid generation name");
  return s;
};
const isPrivate = (ip: unknown) => {
  if (typeof ip !== "string" || !/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) return false;
  const [a = 0, b = 0, c = 0, d = 0] = ip.split(".").map(Number);
  return Math.max(a, b, c, d) < 256 && (a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168));
};

function parse(bytes: Uint8Array, allowed: string[], required: string[]): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new AgentError("invalid_argument", "not JSON"); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new AgentError("invalid_argument", "not an object");
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new AgentError("invalid_argument", `unknown field ${key}`);
  for (const key of required) if (!(key in value)) throw new AgentError("invalid_argument", `missing field ${key}`);
  return value as Record<string, unknown>;
}

function config(bytes: Uint8Array): Config {
  const c = parse(bytes, ["version", "generation", "self", "members", "max_gate_seconds"], ["version", "generation", "self", "members"]) as unknown as Config;
  const bad = (why: string) => new AgentError("invalid_argument", why);
  if (typeof c.version !== "number" || typeof c.generation !== "string" || typeof c.self !== "string" || !Array.isArray(c.members)) throw bad("wrong types");
  for (const m of c.members) {
    if (typeof m !== "object" || m === null || Object.keys(m).sort().join() !== "name,new,old") throw bad("wrong member");
  }
  name(c.generation);
  const gate = c.max_gate_seconds ?? 30;
  if (c.version !== 1) throw bad("version");
  if (!c.members.every((m) => word(m.name))) throw bad("names");
  if (c.members.length < 2 || c.members.length > 64) throw bad("2 to 64 members");
  if (!Number.isInteger(gate) || gate < 1 || gate > 300) throw bad("max_gate_seconds is 1 to 300");
  const ips = c.members.flatMap((m) => [m.old, m.new]);
  if (new Set(c.members.map((m) => m.name)).size !== c.members.length || new Set(ips).size !== ips.length) throw bad("distinct");
  if (!ips.every(isPrivate)) throw bad("private");
  if (!c.members.some((m) => m.name === c.self)) throw bad("self is not a member");
  return c;
}

export class SimAgent {
  configured: string | null;
  restored = false;
  private latest: string | null = null;
  private readonly gens = new Map<string, Gen>();
  private arms = 0;
  private readonly guest: Guest;
  private readonly connections: readonly Connection[];
  readonly behaviour: Behaviour;

  constructor(machine: string | null, guest: Guest, connections: readonly Connection[], behaviour: Behaviour) {
    this.configured = machine;
    this.guest = guest;
    this.connections = connections;
    this.behaviour = behaviour;
  }

  /** What a capture takes with it. */
  image(): AgentImage {
    return structuredClone({ configured: this.configured, latest: this.latest, gens: [...this.gens], time: this.guest.clock() });
  }

  /** The fork's side of a capture: the captured process, adopted as it was at that instant. */
  adopt(image: AgentImage): void {
    this.configured = image.configured;
    this.latest = image.latest;
    this.restored = !this.behaviour.noRestoreHook;
    for (const [id, gen] of structuredClone(image.gens)) {
      gen.adopted = { at: image.time, phase: this.phase(gen, image.time) };
      this.gens.set(id, gen);
    }
  }

  /** The generation's watchdog runs out now. */
  expire(): void {
    const gen = this.latest ? this.gens.get(this.latest) : undefined;
    if (gen && !gen.adopted && this.phase(gen, this.guest.clock()) === "armed") gen.expired = this.guest.clock();
  }

  /** The latest generation's phase, or null if there is none or it never armed. */
  current(): { generation: string; phase: Phase | null; gate: boolean } | null {
    const gen = this.latest ? this.gens.get(this.latest) : undefined;
    if (!gen || !this.latest) return null;
    const t = this.guest.clock();
    const phase = this.phase(gen, t);
    return { generation: this.latest, phase, gate: phase === "armed" || (phase === null && !this.failedStart(gen)) };
  }

  private failedStart(gen: Gen): boolean {
    return this.behaviour.startFails === true
      || (this.behaviour.cancelAtStartup === true && gen.release !== undefined && gen.release < gen.start + this.behaviour.armMs);
  }

  private phase(gen: Gen, t: number): Phase | null {
    const b = this.behaviour;
    if (gen.adopted) {
      if (gen.adopted.phase === "armed" && t >= gen.adopted.at + b.activateMs) return b.activationFails ? "failed" : "active";
      return gen.adopted.phase;
    }
    const armed = gen.start + b.armMs;
    if (t < armed || this.failedStart(gen)) return null;
    const released = gen.release === undefined ? Infinity : Math.max(gen.release, armed) + b.releaseMs;
    const expired = gen.expired ?? armed + (gen.config.max_gate_seconds ?? 30) * b.secondMs;
    if (t >= expired && expired <= released) return "expired";
    return t >= released ? "released" : "armed";
  }

  private report(id: string, gen: Gen, phase: Phase, t: number) {
    const own = gen.config.members.find((m) => m.name === gen.config.self);
    if (!own) throw new Error("no self");
    const fork = phase === "active";
    const flows = this.connections.flatMap((c, n) => {
      const side = c.a === own.name ? { peer: c.b, local_port: c.aPort, peer_port: c.bPort }
        : c.b === own.name ? { peer: c.a, local_port: c.bPort, peer_port: c.aPort } : null;
      return side ? [{ ...side, inode: 1000 + n, state: "inherited", rx: 1, tx: 1 }] : [];
    });
    if (this.behaviour.oneSided?.(gen.arm)) flows.shift();
    const activeAt = (gen.adopted?.at ?? 0) + this.behaviour.activateMs;
    const sequence = phase === "armed" ? 1
      : phase === "active" ? 2 + (this.behaviour.stuckSequence ? 0 : Math.floor((t - activeAt) / this.behaviour.heartbeatMs)) : 2;
    return {
      version: 1, generation: id, self: own.name, phase, ready: phase === "active",
      gate: phase === "armed" || (phase === "failed" && fork) || (phase === "failed" && gen.adopted) ? "closed" : phase === "active" ? "open" : "removed",
      address: gen.adopted && (phase === "active" || phase === "failed") ? this.behaviour.wrongAddress ?? own.new : own.old,
      // An armed agent reports once, and that report is read until its release: its time is that of the arming, whenever it is read.
      sequence, t: Math.floor((phase === "armed" ? gen.start + this.behaviour.armMs : t) / 1000), error: phase === "failed" ? "activation failed" : null, flows,
      skipped: { not_established: this.behaviour.opening?.(gen.arm) ?? {}, outside: 0, other_local: 0 },
      counters: { rx: 0, tx: 0, gated: 0, collisions: 0, errors: 0, fresh: 0, unplanned: 0, malformed: 0 },
    };
  }

  private view(asked: string | null | undefined) {
    const id = asked ?? this.latest;
    const payload = {
      version: 1, configured: this.configured !== null, configured_machine: this.configured, restore_hook_seen: this.restored,
      generation: id, worker: "idle", ready: false, status: null as ReturnType<SimAgent["report"]> | null,
      exit_code: null as number | null, signal: null, error: null as string | null,
    };
    if (id === null || id === undefined) return payload;
    name(id);
    const gen = this.gens.get(id);
    if (!gen) throw new AgentError("not_found", "generation not found");
    const t = this.guest.clock();
    const phase = this.phase(gen, t);
    if (phase === null) {
      payload.worker = this.failedStart(gen) ? "exited" : "running";
      if (this.failedStart(gen)) Object.assign(payload, { exit_code: 1, error: "release exists; every generation needs a new directory" });
      return payload;
    }
    payload.status = this.report(id, gen, phase, t);
    payload.worker = phase === "released" || phase === "expired" ? "exited" : "running";
    if (payload.worker === "exited") payload.exit_code = 0;
    if (phase === "failed") payload.error = payload.status.error;
    const own = gen.config.members.find((m) => m.name === gen.config.self);
    payload.ready = phase === "active" && payload.status.address === own?.new && this.guest.address() === own?.new;
    return payload;
  }

  private arm(bytes: Uint8Array) {
    const c = config(bytes);
    const text = Buffer.from(bytes).toString("base64");
    const known = this.gens.get(c.generation);
    if (known) {
      if (known.bytes !== text) throw new AgentError("already_exists", "generation already used with another plan");
      return this.view(c.generation);
    }
    const own = c.members.find((m) => m.name === c.self);
    if (this.configured === null) throw new AgentError("failed_precondition", "waiting for Virtax Configure");
    if (this.restored || this.guest.address() !== own?.old) throw new AgentError("failed_precondition", "Arm requires the original guest address");
    for (const [id, gen] of this.gens) {
      const phase = this.phase(gen, this.guest.clock());
      if ((phase === null && !this.failedStart(gen)) || phase === "armed" || phase === "active" || phase === "failed") {
        throw new AgentError("failed_precondition", `another generation is running: ${id}`);
      }
    }
    this.gens.set(c.generation, { bytes: text, config: c, start: this.guest.clock(), arm: ++this.arms });
    this.latest = c.generation;
    return this.view(c.generation);
  }

  private release(id: string) {
    const view = this.view(name(id));
    if (this.restored || view.status?.phase === "active") throw new AgentError("failed_precondition", "Release is for originals only");
    const gen = this.gens.get(id);
    if (gen && view.worker === "running") gen.release ??= this.guest.clock();
    return this.view(id);
  }

  /** One RPC, by its short name. */
  handle(method: string, bytes: Uint8Array): Uint8Array {
    let answer;
    if (method === "Arm") answer = this.arm(bytes);
    else if (method === "Status") {
      const r = parse(bytes, ["generation"], []);
      if (r["generation"] !== undefined && r["generation"] !== null && typeof r["generation"] !== "string") throw new AgentError("invalid_argument", "generation");
      answer = this.view(r["generation"] as string | null | undefined);
    } else {
      const r = parse(bytes, ["generation"], ["generation"]);
      if (typeof r["generation"] !== "string") throw new AgentError("invalid_argument", "generation");
      answer = this.release(r["generation"]);
    }
    return new TextEncoder().encode(JSON.stringify(answer));
  }
}
