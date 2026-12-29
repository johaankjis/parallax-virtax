/**
 * The contracts between the coordinator, its tests, the PostgreSQL demonstration and the reliability runner.
 * docs/coordinator-contract.md says what they mean. Frozen: only the manager changes this file.
 */
import type { GroupMember } from "../../agent/interface.ts";

// ---------------------------------------------------------------- the cluster, as the coordinator sees it

export type Kind = "network" | "disk" | "point" | "machine";
export type MachinePhase = "running" | "paused" | "stopped" | "hibernated";

/** Every call takes one. When `signal` aborts, the call rejects at once with a CloudError (`unknown` if it may have been sent). */
export interface Call {
  readonly signal: AbortSignal;
}

/**
 * refused: the cluster answered no, or the request was never sent (`not-sent`); nothing has changed, and nothing will.
 * missing: the thing named in the call is not there; nothing has changed.
 * unknown: no answer, or not a clear one. A change MAY have been made, or may still be made at any later time: nothing that can be read afterwards,
 *          and no time that passes, shows that it will not.
 */
export type CloudFailure = "refused" | "missing" | "unknown";

export class CloudError extends Error {
  readonly kind: CloudFailure;
  /** The cluster's own code, such as `range-taken`, `address-taken`, `wrong-phase`, `point-failed`, `timed-out`. */
  readonly code: string;
  constructor(kind: CloudFailure, code: string, message: string) {
    super(message);
    this.name = "CloudError";
    this.kind = kind;
    this.code = code;
  }
}

export interface NetView {
  readonly name: string;
  readonly network: string;
  readonly ip: string;
  readonly names: readonly string[];
  /** `false`: no way out. `true` or `"rules"`: some. */
  readonly egress: boolean | "rules";
}

export interface BlockView {
  readonly name: string;
  readonly disk: string;
  /** The boot disk is the block named `boot`. */
  readonly boot: boolean;
  readonly mountAt?: string;
}

export interface MachineView {
  readonly id: string;
  readonly name: string;
  readonly phase: MachinePhase;
  /** Where the cluster is taking it. A pause that is still to land shows here first. */
  readonly wanted: MachinePhase;
  readonly nets: readonly NetView[];
  readonly blocks: readonly BlockView[];
  readonly services: readonly string[];
  readonly tags: readonly string[];
  readonly labels: Readonly<Record<string, string>>;
}

export interface PointView {
  readonly id: string;
  readonly of: string;
  readonly ready: boolean;
  /** Block name to frozen disk. */
  readonly disks: Readonly<Record<string, string>>;
  readonly tags: readonly string[];
  readonly labels: Readonly<Record<string, string>>;
}

/** Anything the cluster lists, enough to decide who owns it. */
export interface Item {
  readonly kind: Kind;
  readonly id: string;
  readonly name: string;
  readonly tags: readonly string[];
  readonly labels: Readonly<Record<string, string>>;
  /**
   * Where it is, as far as the cluster says so with it: the networks that a machine's devices are on, the machine that a point is of, the range of a
   * network. What an operation made is where the operation put it, so a thing that is elsewhere is not removed, whatever marks and name it has.
   */
  readonly nets?: readonly string[];
  readonly of?: string;
  readonly range?: string;
}

/** How a thing is marked when it is made. `tag` is the operation's, `key` is unique within the operation. */
export interface Mark {
  readonly name: string;
  readonly tag: string;
  readonly key: string;
}

export interface NewNet {
  readonly name: string;
  readonly network: string;
  readonly ip: string;
  readonly names: readonly string[];
  readonly egress: false;
}

export interface NewFork {
  readonly point: string;
  readonly bootDisk: string;
  readonly blocks: readonly { readonly name: string; readonly disk: string; readonly mountAt?: string }[];
  readonly nets: readonly NewNet[];
}

/** A fork whose machine can be asked for in one request. `from` is the adapter's own. */
export interface PreparedFork {
  readonly fork: NewFork;
  readonly from: unknown;
}

export interface ExecOptions {
  /** root unless given */
  readonly user?: string;
  readonly input?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * All the coordinator may ask of a cluster. The SDK adapter implements it over Virtax 0.1.19; tests implement it in memory.
 * No method retries, and none looks up or repairs anything by itself: deciding is the coordinator's.
 */
export interface Cloud {
  version(call: Call): Promise<{ readonly build: string }>;
  /** The worker's memory in use, for benchmarks. */
  memoryInUse(call: Call): Promise<number>;

  machine(id: string, call: Call): Promise<MachineView>;
  machines(call: Call): Promise<readonly MachineView[]>;
  networks(call: Call): Promise<readonly { readonly id: string; readonly range?: string }[]>;
  /** Everything there is, or everything with this tag. */
  list(call: Call, tag?: string): Promise<readonly Item[]>;
  /** One thing as it is now, asked for by its ID. */
  item(kind: Kind, id: string, call: Call): Promise<Item>;

  /** Answers when the cluster has taken the request; the machine is NOT paused yet: its phase has to be read. A cluster may refuse a machine that does not run. */
  pause(machine: string, call: Call): Promise<void>;
  /** Answers when the cluster has taken the request; the machine does NOT run yet: its phase has to be read. A cluster may refuse a machine that is not paused. */
  resume(machine: string, call: Call): Promise<void>;
  /** Answers when the cluster has taken the request; the point is NOT ready yet. */
  capture(machine: string, mark: Mark, call: Call): Promise<PointView>;
  /** Waits until the point is ready. A point that can never be is refused with `point-failed`. */
  pointReady(point: string, call: Call): Promise<PointView>;

  createNetwork(range: string, mark: Mark, call: Call): Promise<string>;
  copyDisk(disk: string, mark: Mark, call: Call): Promise<string>;
  diskReady(disk: string, call: Call): Promise<void>;
  /** Reads all that is needed to ask for the machine. Changes nothing, and may be given up at any time. */
  prepareFork(fork: NewFork, call: Call): Promise<PreparedFork>;
  /** One request, begun at once. Answers when the cluster has taken it, before the machine runs. */
  createFork(fork: PreparedFork, mark: Mark, call: Call): Promise<string>;
  /** Waits until the machine is running. */
  running(machine: string, call: Call): Promise<void>;

  /** Answers once stopped, by force. Stopping a stopped machine is not an error. */
  stop(machine: string, call: Call): Promise<void>;
  /** Removes a stopped machine only; its disks stay. */
  removeMachine(machine: string, call: Call): Promise<void>;
  removeDisk(disk: string, call: Call): Promise<void>;
  removePoint(point: string, call: Call): Promise<void>;
  removeNetwork(network: string, call: Call): Promise<void>;

  /** One request to the machine's guest service `parallax-agent`. */
  agent(machine: string, method: string, request: Uint8Array, call: Call): Promise<Uint8Array>;
  exec(machine: string, command: readonly string[], options: ExecOptions, call: Call): Promise<ExecResult>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------- operations

/** In this order. `needs-recovery` is any of them with no live process behind it. */
export const STATES = [
  "planned", "network-ready", "arming", "armed", "pausing", "paused", "capturing", "captured", "resuming", "resumed",
  "releasing", "released", "copying", "creating", "activating", "checking", "complete",
] as const;
export type State = (typeof STATES)[number];

/**
 * running:     work goes on, or its process died (then `recover`).
 * complete:    the fork is up.
 * rolled-back: the fork failed or was cancelled; the originals it paused run, their gates are released, and nothing it made is left.
 * removed:     a complete fork was removed; nothing owned is left.
 * attention:   something could not be put right (`errors`: `recover` may be run again), or something cannot be known (`doubts`): a request had no answer
 *              and may still arrive, or an original is paused and no answer says that this operation paused it. Only `acknowledge` ends doubts.
 *              The group takes no other fork meanwhile.
 * Of an operation that was acknowledged, `rolled-back` and `removed` say this of what was known then: see `acknowledged`.
 */
export type Outcome = "running" | "complete" | "rolled-back" | "removed" | "attention";

/** Written `asked` before the request is sent, `made` with its ID after the answer, `gone` once confirmed absent, or if it was refused or never sent. The key is used once. */
export interface Owned {
  readonly key: string;
  readonly kind: Kind;
  id: string | null;
  state: "asked" | "made" | "gone";
  /** The request had no answer: the ID was found by the marks, and the caller had said that such things are the operation's (`Setup.adopt`). */
  inferred?: true;
}

export interface Member {
  readonly name: string;
  /** Control-plane ID of the original. */
  readonly machine: string;
}

export interface Group {
  readonly version: 1;
  readonly name: string;
  readonly network: string;
  readonly members: readonly Member[];
}

export interface Generation {
  readonly id: string;
  /** The exact bytes sent with Arm, per member, base64. Kept so that a repetition is identical. */
  readonly arm: Readonly<Record<string, string>>;
  state: "arming" | "released";
}

/** One file per operation, replaced whole and synced before every request that changes something and after its answer. */
export interface Journal {
  readonly version: 1;
  /** `op-` and 16 hexadecimal digits. Also the tag, as `parallax-<id>`. */
  readonly id: string;
  readonly tag: string;
  readonly group: Group;
  readonly fork: string;
  readonly startedAt: string;
  /**
   * Whoever works on it now, or null. `started` tells the process from any other with the same number: the boot, the process namespace and its start
   * time, as store.ts writes them. Of an owner that cannot be looked up from here nobody knows whether it has ended.
   */
  owner: { readonly pid: number; readonly started: string; /** One thread of it. */ readonly context?: string } | null;
  state: State;
  outcome: Outcome;
  network: { readonly range: string; readonly id: string | null } | null;
  /** The plan: old and new addresses. */
  members: GroupMember[];
  /** The last one is the current one. */
  generations: Generation[];
  /**
   * A pause or a resume of an original may have been asked: on disk before the first pause is asked. It says what may be on its way, never what arrived.
   * Cleared only by the process that sent every one of these requests itself, once each had its answer and every original was read as running after
   * that, or by `acknowledge`. A process that takes the operation up from this file cannot clear it: it never saw the answers.
   */
  pauseAsked: boolean;
  /**
   * Members whose pause this operation asked for and the cluster took, by the answer to that very request, that were not read as meant to run since, and whose
   * resume was not asked. A name is added after the answer and so may be missing here; none is here whose pause was not taken. It is taken away, on disk,
   * before the resume is sent, and is not used again after that unless the cluster clearly refused: then once more, see `retried`. Only the run that had the answer
   * may go by it: to any other it is a record of what was paused and gives no right to resume, because what ended the claim may not have reached the disk. See
   * `Setup.exclusive`.
   */
  paused?: string[];
  /**
   * Members whose resume the cluster clearly refused, which shows that it did nothing, and whose one further resume was then asked: named here, on disk, before
   * that second request is sent. Whoever is named here is not resumed again by the run that paused it, whatever became of the second request. It is kept as what
   * happened, also after the operation has ended.
   */
  retried?: string[];
  owned: Owned[];
  /** What went wrong, first one first. */
  errors: string[];
  result: ForkResult | null;
  /**
   * As the last way back found it, what cannot be known: requests that were sent, or may have been, and of which no answer is known, any of which may still
   * arrive; and originals that are paused without a claim of this operation to that pause. No time that passes takes one away, and nothing that is
   * read does, except the thing a request made or the generation it armed being found, or the original being seen to run.
   */
  doubts?: string[];
  /** The operator took note of these and closed the operation with `acknowledge`. From then on nothing of it touches the originals again. */
  acknowledged?: { readonly at: string; readonly doubts: readonly string[] };
  /** Something of its evidence could not be written. */
  evidenceLost?: true;
}

// ---------------------------------------------------------------- requests and results

export interface Limits {
  /** Milliseconds. Tests make them small. */
  readonly request: number;
  readonly armed: number;
  readonly armToPause: number;
  readonly held: number;
  readonly create: number;
  readonly activate: number;
  readonly recovery: number;
  /**
   * How long the way back gives a request without an answer to show what it did, before it looks for the last time. Most late ones arrive within it.
   * It is a convenience and proves nothing: what is still unanswered after it stays a doubt.
   */
  readonly settle: number;
  readonly poll: number;
  /** Seconds, given to the agent. */
  readonly watchdog: number;
  /** Re-arms allowed before the pause, for an opening connection only. */
  readonly rearms: number;
}

export const LIMITS: Limits = {
  request: 10_000, armed: 10_000, armToPause: 25_000, held: 20_000, create: 60_000, activate: 30_000,
  recovery: 300_000, settle: 5_000, poll: 100, watchdog: 60, rearms: 2,
};

export interface BranchMember {
  readonly name: string;
  readonly original: string;
  readonly fork: string;
  readonly old: string;
  readonly new: string;
  /** Inherited connections of this member, as the armed original reported them. */
  readonly connections: number;
}

/** What the caller's own check is given, once every agent of the fork is active. */
export interface ReadyFork {
  readonly operation: string;
  readonly group: string;
  readonly fork: string;
  readonly network: string;
  readonly members: readonly BranchMember[];
}

export interface CheckResult {
  readonly ok: boolean;
  readonly detail: string;
}

export interface ForkRequest {
  readonly group: string;
  /** 1 to 40 of a-z 0-9 -, unique among existing forks. */
  readonly name: string;
  /** Not ok, or throwing: the whole fork is removed. */
  readonly check?: (fork: ReadyFork, call: Call) => Promise<CheckResult>;
  /** Told the operation's ID once its journal is on disk, before anything is asked of the cluster. If it throws, nothing is. */
  readonly begun?: (operation: string) => void | Promise<void>;
}

export interface Rearm {
  readonly generation: string;
  /** The only reason there is: a member reported SYN_SENT or SYN_RECV. */
  readonly reason: "connection-opening";
  readonly states: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

/** Milliseconds, measured by the coordinator. null: not reached. */
export interface Timings {
  readonly total: number;
  /** First Arm of the last generation to the last confirmed release. */
  readonly gated: number | null;
  /** First pause asked to last original seen running: an upper bound for each original's pause. */
  readonly paused: number | null;
  readonly pausedByMember: Readonly<Record<string, number>>;
  /** First capture asked to last point ready. */
  readonly captured: number | null;
  /** From the command to every agent active, and to the caller's check passed. */
  readonly active: number | null;
  readonly healthy: number | null;
}

export interface ForkResult {
  readonly version: 1;
  readonly operation: string;
  readonly group: string;
  readonly fork: string;
  readonly outcome: "complete" | "rolled-back" | "attention";
  /** The furthest state reached. */
  readonly reached: State;
  readonly cancelled: boolean;
  readonly errors: readonly string[];
  readonly rearms: readonly Rearm[];
  readonly members: readonly BranchMember[];
  readonly timings: Timings;
  /** Owned things not confirmed gone, when not complete. */
  readonly left: readonly { readonly kind: Kind; readonly key: string; readonly id: string | null }[];
  /** Only if there is any: what cannot be known. See `Journal.doubts`. */
  readonly doubts?: readonly string[];
  /** Only if `doubts` reports originals that are paused: what `acknowledge` has to be given to close over them. */
  readonly report?: string;
}

export interface RecoverResult {
  readonly operation: string;
  readonly before: Outcome;
  readonly outcome: Outcome;
  /** What was done, in order; empty if nothing had to be. */
  readonly actions: readonly string[];
  /** What could not be put right. Running `recover` again may help. */
  readonly errors: readonly string[];
  /** Only if there is any: what cannot be known. See `Journal.doubts`. No `recover` ends these; `acknowledge` does. */
  readonly doubts?: readonly string[];
  /** Only if `doubts` reports originals that are paused: what `acknowledge` has to be given to close over them. */
  readonly report?: string;
}

export interface ForkStatus {
  readonly operation: string;
  readonly group: string;
  readonly fork: string;
  readonly outcome: Outcome;
  readonly state: State;
  readonly members: readonly { readonly name: string; readonly machine: string | null; readonly phase: MachinePhase | "missing"; readonly ready: boolean }[];
}

/** What the command line, the reliability runner and the tests use. `cancel` stops the way forward, never the recovery. */
export interface Coordinator {
  createGroup(name: string, machines: Readonly<Record<string, string>>, cancel?: AbortSignal): Promise<Group>;
  removeGroup(name: string): Promise<void>;
  /** Rejects with UsageError only if nothing was started. Every other end is a ForkResult. */
  fork(request: ForkRequest, cancel?: AbortSignal): Promise<ForkResult>;
  remove(fork: string): Promise<RecoverResult>;
  /**
   * Every operation that is not at rest: dead ones, `attention` ones, and closed ones with something never confirmed. `takeOver`: an owner that cannot be
   * looked up from here (another container, an earlier boot) is taken for ended, on the caller's word.
   */
  recover(options?: { readonly takeOver?: boolean }): Promise<readonly RecoverResult[]>;
  /**
   * Runs the way back of an unfinished fork once more and, if nothing is wrong but its doubts, closes it: the operator has looked at the originals and
   * accepts that a request without an answer may still arrive, and that an original which is still paused stays so; parallax puts neither right after this.
   * It does not close over an original that is paused unless it is given the `report` that names it, which only an answer that arrived can have told: without
   * it, or if other originals are paused by now, that is reported, and the call is to be made again with the new one.
   */
  acknowledge(fork: string, report?: string): Promise<RecoverResult>;
  list(): Promise<readonly Journal[]>;
  status(fork: string): Promise<ForkStatus>;
}

/**
 * cli/src/coordinator.ts exports `coordinator(setup: Setup): Coordinator`.
 * cli/src/cloud.ts exports `virtaxCloud(options?: { endpoint?: string; apiKey?: string }): Promise<Cloud>`.
 */
export interface Setup {
  readonly cloud: Cloud;
  /** The state directory. Made with mode 0700 if it is not there. */
  readonly state: string;
  readonly limits?: Partial<Limits>;
  /** Machine IDs that nothing may change. */
  readonly protect?: readonly string[];
  readonly onEvent?: (event: Event) => void;
  /** Called after each journal write is on disk, before anything else is done. Never returning, or throwing, stands for the death of the process there. */
  readonly onJournal?: (journal: Journal) => void | Promise<void>;
  /** Whether an operation's owner may still live: `false` only if it has ended for certain. By default a look at the process table. Tests replace it to stand for a death. */
  readonly alive?: (owner: { readonly pid: number; readonly started: string }) => boolean;
  /**
   * The caller's word that nobody else pauses or resumes the originals of its groups while one of their operations is unfinished. Nothing can check that.
   * With it, an original that is paused while the operation may have asked for its pause (`Journal.pauseAsked`) counts as paused by the operation and is
   * resumed. Without it, only an original whose pause was answered to this very run is, once, and once more only after the cluster's clear no to that request
   * (`Journal.retried`); any other is reported and left as it is, also by a recovery after a crash, and so is one whose resume could not be written down first.
   */
  readonly exclusive?: boolean;
  /**
   * The caller's word that whatever carries the marks of one of its operations was made by that operation. Nothing can check that: marks can be copied. With it
   * the one thing that has the marks of a request without an answer counts as made by it and is removed. Without it, it is reported and left as it is.
   */
  readonly adopt?: boolean;
  /**
   * Asked by `recover`, `remove` and `acknowledge` about each operation, with its lock held and its journal read again, before anything is done: why it may
   * not be touched, or undefined. For a caller that knows which operations there can be.
   */
  readonly admit?: (journal: Journal) => string | undefined;
}

export class UsageError extends Error {
  override name = "UsageError";
}

// ---------------------------------------------------------------- evidence

/** One line of events.jsonl. */
export interface Event {
  readonly v: 1;
  /** Wall clock, ISO 8601, and milliseconds since the operation began. */
  readonly at: string;
  readonly ms: number;
  readonly operation: string;
  readonly state: State;
  /** `call`: a request ended. `state`: a state was entered. `note`: anything else worth keeping. */
  readonly type: "call" | "state" | "note";
  readonly what: string;
  readonly member?: string;
  readonly id?: string;
  readonly outcome?: "ok" | CloudFailure;
  readonly took?: number;
  readonly detail?: string;
}
