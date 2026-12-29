/**
 * Milestone 2 reliability runner.
 * Follows docs/coordinator-contract.md "Counting for Milestone 2" and "Reliability evidence":
 * - Every attempt runs fork, checks, removal (when complete), inventory comparison, and original follow-up.
 * - Appends and fsyncs one JSON line per attempt to attempts.jsonl.
 * - Computes summary.json from attempts.jsonl alone.
 * - Never omits attempts, never retries silently, fails on any missing evidence.
 * - Always stops on `attention` (originals may be paused).
 * - Ctrl-C finishes and cleans up the current attempt before stopping.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFile, mkdir, open, readFile, readdir, rename, stat, truncate } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  LIMITS,
  type Call,
  type CheckResult,
  type Cloud,
  type Coordinator,
  type ForkResult,
  type Item,
  type ReadyFork,
  type RecoverResult,
} from "../cli/src/types.ts";
import { coordinatorProblems, forkResult as forkShape, recoverResult as removalShape, remains, type Remains } from "./evidence.ts";
import { canonical, flag, like, list, map, number, object, one, orNull, record as shapeOf, said, text, time, whole } from "./shape.ts";

/** The check that every fork which counts has: the coordinator's own records, judged. */
export const COORDINATOR_CHECK = "coordinator-evidence";

export interface AttemptCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly mandatory: boolean;
}

export interface AttemptRecord {
  readonly version: 1;
  readonly attempt: number;
  readonly startedAt: string;
  readonly fork: ForkResult;
  readonly checks: readonly AttemptCheck[];
  readonly removal: RecoverResult | null;
  readonly inventorySame: boolean;
  readonly memory: { readonly before: number; readonly during: number } | null;
  readonly success: boolean;
  readonly reasons: readonly string[];
  readonly consecutive: number;
  /** The checks that a success has to have, each once, mandatory and passed: all that the acceptance names, or that were reported, and the coordinator's own. */
  readonly requiredChecks: readonly string[];
  /** Why its re-arms are not known: the records of its operation could not be read. The number in `fork` is then no count. */
  readonly unaccounted?: string;
  readonly simulated?: boolean;
  /** Every file of its evidence as it was when it was recorded, with its SHA-256: those of its directory, and the coordinator's own of an operation that is at rest. */
  readonly files: Readonly<Record<string, string>>;
  /** SHA-256 of the line before it and of all of this one. A line that was changed, left out or put elsewhere does not fit. It is no signature. */
  readonly seal: string;
}

export interface TimingStats {
  readonly median: number | null;
  readonly worst: number | null;
  readonly values: readonly number[];
}

export interface ReliabilitySummary {
  readonly version: 1;
  readonly attempts: number;
  readonly successes: number;
  readonly rearms: number;
  /** Attempts whose re-arms are not known, and not in `rearms`. */
  readonly unaccounted: readonly number[];
  readonly resets: readonly { readonly attempt: number; readonly reasons: readonly string[] }[];
  readonly consecutive: number;
  readonly required: number;
  readonly met: boolean;
  readonly timings: Readonly<Record<string, TimingStats>>;
  readonly simulated?: boolean;
  /** Only if there is any: what was wrong with the evidence when all of it was judged once more. Then the goal is not met. */
  readonly problems?: readonly string[];
}

export interface ReliabilityChecks {
  beforeFork?(attempt: number, attemptDir: string, call: Call): Promise<void>;
  forkCheck?(attempt: number, attemptDir: string, fork: ReadyFork, call: Call): Promise<CheckResult>;
  afterRemoval(
    attempt: number,
    attemptDir: string,
    forkResult: ForkResult,
    removal: RecoverResult | null,
    call: Call,
  ): Promise<readonly AttemptCheck[]>;
  /** Judges a recorded attempt once more, from its directory alone. It has to pass every one of `requiredChecks` again. */
  judge?(attempt: number, attemptDir: string, forkResult: ForkResult): Promise<readonly AttemptCheck[]>;
  /** Evidence filenames expected inside attemptDir; any missing/unreadable file is a failure. */
  readonly requiredEvidenceFiles?: readonly string[];
  /** The names of all checks that `afterRemoval` has to answer, each once, mandatory and passed. One that it leaves out is a failure. */
  readonly requiredChecks?: readonly string[];
}

export interface ReliabilityOptions {
  readonly coordinator: Coordinator;
  readonly cloud: Cloud;
  readonly group: string;
  readonly checks: ReliabilityChecks;
  readonly outDir: string;
  /** The coordinator's state directory. Without it nothing can count, so it may be left out only in a simulation. */
  readonly coordinatorState?: string;
  readonly forkPrefix?: string;
  readonly required?: number;
  readonly maxAttempts?: number;
  /** After it no new attempt begins. */
  readonly maxDurationMs?: number;
  /** How much longer the last one may go forward; then it is ended and put right, which is not cut short. */
  readonly lastAttemptMs?: number;
  readonly stopOnFirstFailure?: boolean;
  readonly simulated?: boolean;
  readonly signal?: AbortSignal;
  readonly handleSigint?: boolean;
  readonly callTimeoutMs?: number;
  /** For all checks of one fork. Default 90000. */
  readonly checkTimeoutMs?: number;
  readonly onAttempt?: (record: AttemptRecord) => void;
}

export type StoppedReason =
  | "met"
  | "attention"
  | "first-failure"
  | "max-attempts"
  | "max-duration"
  | "interrupted";

export interface ReliabilityRunResult {
  readonly summary: ReliabilitySummary;
  readonly attemptsPath: string;
  readonly summaryPath: string;
  readonly stoppedReason: StoppedReason;
  /** As this process has them: what is on disk later has to be the same (`recheck`). */
  readonly records: readonly AttemptRecord[];
}

export class CorruptAttemptsError extends Error {
  override name = "CorruptAttemptsError";
}

/** What is wrong with the set of checks itself: one that has to be there and is not, is there twice, or does not count. */
function checkSetProblems(checks: readonly AttemptCheck[], required: readonly string[] = []): string[] {
  const names = checks.map((c) => c.name), twice = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
  return [
    ...twice.map((n) => `check ${n} was reported more than once`),
    ...required.flatMap((n) => {
      const own = checks.find((c) => c.name === n);
      return own === undefined ? [`missing mandatory check: ${n}`] : own.mandatory ? [] : [`check ${n} was not reported as mandatory`];
    }),
  ];
}

/** Why these answers of the coordinator are no success, whatever its records say. */
function answerProblems(fork: ForkResult, removal: RecoverResult | null): string[] {
  const problems: string[] = [];
  if (fork.outcome !== "complete" || fork.reached !== "complete") problems.push(`fork outcome: ${fork.outcome}, reached ${fork.reached}${fork.errors.length ? ` (${fork.errors.join("; ")})` : ""}`);
  else if (fork.cancelled || fork.errors.length > 0 || fork.left.length > 0 || fork.doubts !== undefined || fork.report !== undefined) problems.push("the fork is said to be complete, and to be cancelled, to have errors or doubts, or to have left something");
  if (fork.rearms.length > LIMITS.rearms) problems.push(`${fork.rearms.length} re-arms, of ${LIMITS.rearms} allowed`);
  if (removal === null) {
    if (fork.outcome === "complete") problems.push("the fork was not removed");
    return problems;
  }
  if (removal.operation !== fork.operation) problems.push(`${removal.operation} was removed, not ${fork.operation}`);
  if (removal.outcome !== "removed" || removal.before !== "complete" || removal.errors.length > 0 || removal.doubts !== undefined || removal.report !== undefined) {
    problems.push(`removal outcome: ${removal.outcome}, from ${removal.before}${[...removal.errors, ...(removal.doubts ?? [])].length ? ` (${[...removal.errors, ...(removal.doubts ?? [])].join("; ")})` : ""}`);
  }
  return problems;
}

const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
const HASH = like(/^[0-9a-f]{64}$/, "a SHA-256");
/** The seal of a record: over the seal of the one before it and all that this one says. */
export const sealed = (record: Omit<AttemptRecord, "seal">, before: AttemptRecord | undefined): AttemptRecord => {
  const { seal: _seal, ...rest } = record as AttemptRecord;
  return { ...rest, seal: sha256(`${before?.seal ?? ""}\n${canonical(rest)}`) };
};

const attemptShape = shapeOf({
  version: one(1), attempt: whole(1), startedAt: time, fork: forkShape, checks: list(shapeOf({ name: said, ok: flag, detail: text, mandatory: flag })), removal: orNull(removalShape), inventorySame: flag,
  memory: orNull(shapeOf({ before: number, during: number })), success: flag, reasons: list(said), consecutive: whole(), requiredChecks: list(said), files: map(HASH), seal: HASH,
}, { unaccounted: said, simulated: one(true) });

function validateAttemptRecord(parsed: unknown, lineNo: number, before: AttemptRecord | undefined): AttemptRecord {
  const damaged = (what: string) => new CorruptAttemptsError(`damaged line ${lineNo} in attempts.jsonl: ${what}`);
  if (object(parsed) && parsed["attempt"] !== lineNo) throw damaged(`expected attempt ${lineNo}, got ${String(parsed["attempt"])}`);
  const wrong = attemptShape(parsed, "it");
  if (wrong !== undefined) throw damaged(wrong);
  const r = parsed as AttemptRecord, own = `${r.fork.operation}-`;
  const sound = r.reasons.length === 0 && r.unaccounted === undefined && r.inventorySame && answerProblems(r.fork, r.removal).length === 0 && r.requiredChecks.length > 0 && checkSetProblems(r.checks, r.requiredChecks).length === 0 &&
    r.checks.every((c) => c.ok || !c.mandatory) && (r.simulated === true || (r.requiredChecks.includes(COORDINATOR_CHECK) && r.fork.rearms.every((a, i) => a.generation === `${own}${i + 1}`) &&
      [r.fork.timings.gated, r.fork.timings.paused, r.fork.timings.captured, r.fork.timings.active, r.fork.timings.healthy].every((t) => t !== null)));
  if (r.success !== sound) throw new CorruptAttemptsError(`line ${lineNo} in attempts.jsonl contradicts itself: success is ${r.success}, its evidence says ${sound}`);
  const consecutive = r.success ? (before?.consecutive ?? 0) + 1 : 0;
  if (r.consecutive !== consecutive) throw new CorruptAttemptsError(`line ${lineNo} in attempts.jsonl contradicts those before it: ${r.consecutive} in a row, not ${consecutive}`);
  return r;
}

/** Parse and validate attempts.jsonl strictly. Throws CorruptAttemptsError on any damaged, truncated, or gapped line. */
export function parseAttemptsJsonl(raw: string): AttemptRecord[] {
  if (raw.length === 0) return [];
  const lines = raw.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  const records: AttemptRecord[] = [];
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i] ?? "";
    if (!line.trim()) {
      throw new CorruptAttemptsError(`damaged line ${lineNo} in attempts.jsonl: empty line`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err: unknown) {
      throw new CorruptAttemptsError(
        `damaged or cut line ${lineNo} in attempts.jsonl: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const record = validateAttemptRecord(parsed, lineNo, records.at(-1));
    if (record.success && records.some((r) => r.success && r.fork.operation === record.fork.operation)) {
      throw new CorruptAttemptsError(`line ${lineNo} in attempts.jsonl counts ${record.fork.operation} a second time`);
    }
    if (sealed(record, records.at(-1)).seal !== record.seal) throw new CorruptAttemptsError(`line ${lineNo} in attempts.jsonl is not as it was written, or not after the line that it was written after`);
    records.push(record);
  }
  return records;
}

export async function readAttemptsFile(attemptsPath: string): Promise<AttemptRecord[]> {
  const raw = await readFile(attemptsPath, "utf8");
  return parseAttemptsJsonl(raw);
}

function computeTimingStats(values: readonly number[]): TimingStats {
  if (values.length === 0) {
    return { median: null, worst: null, values: [] };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const worst = sorted[sorted.length - 1]!;
  return { median, worst, values: [...values] };
}

/** Compute summary.json strictly from parsed AttemptRecord entries (recomputes consecutive, resets, rearms, timings). */
export function summarizeAttempts(records: readonly AttemptRecord[], required = 20, problems: readonly string[] = []): ReliabilitySummary {
  let successes = 0;
  let rearms = 0;
  let consecutive = 0;
  const resets: { readonly attempt: number; readonly reasons: readonly string[] }[] = [];
  let simulated = false;

  const timingBuckets: Record<string, number[]> = {
    total: [],
    gated: [],
    paused: [],
    captured: [],
    active: [],
    healthy: [],
  };

  for (const r of records) {
    if (r.simulated) simulated = true;
    if (r.unaccounted === undefined) rearms += r.fork.rearms.length;
    if (r.success) {
      successes += 1;
      consecutive += 1;
    } else {
      consecutive = 0;
      resets.push({ attempt: r.attempt, reasons: [...r.reasons] });
    }

    const t = r.fork.timings;
    if (typeof t.total === "number" && Number.isFinite(t.total)) timingBuckets.total!.push(t.total);
    if (typeof t.gated === "number" && Number.isFinite(t.gated)) timingBuckets.gated!.push(t.gated);
    if (typeof t.paused === "number" && Number.isFinite(t.paused)) timingBuckets.paused!.push(t.paused);
    if (typeof t.captured === "number" && Number.isFinite(t.captured)) timingBuckets.captured!.push(t.captured);
    if (typeof t.active === "number" && Number.isFinite(t.active)) timingBuckets.active!.push(t.active);
    if (typeof t.healthy === "number" && Number.isFinite(t.healthy)) timingBuckets.healthy!.push(t.healthy);
  }

  const timings: Record<string, TimingStats> = {};
  for (const [k, vals] of Object.entries(timingBuckets)) {
    timings[k] = computeTimingStats(vals);
  }

  return {
    version: 1,
    attempts: records.length,
    successes,
    rearms,
    unaccounted: records.filter((r) => r.unaccounted !== undefined).map((r) => r.attempt),
    resets,
    consecutive,
    required,
    met: consecutive >= required && problems.length === 0,
    timings,
    ...(problems.length > 0 ? { problems: [...problems] } : {}),
    ...(simulated ? { simulated: true } : {}),
  };
}

export async function summarizeAttemptsFile(attemptsPath: string, required = 20): Promise<ReliabilitySummary> {
  const records = await readAttemptsFile(attemptsPath);
  return summarizeAttempts(records, required);
}

/** Compare cluster inventory before and after an attempt by (kind, id). */
export function compareInventory(
  before: readonly Item[],
  after: readonly Item[],
): { readonly same: boolean; readonly detail: string } {
  const countMap = (items: readonly Item[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const item of items) {
      const key = `${item.kind}:${item.id}`;
      m.set(key, (m.get(key) ?? 0) + 1);
    }
    return m;
  };
  const bMap = countMap(before);
  const aMap = countMap(after);
  const added: string[] = [];
  const removed: string[] = [];

  for (const [key, count] of aMap) {
    const diff = count - (bMap.get(key) ?? 0);
    for (let i = 0; i < diff; i++) added.push(key);
  }
  for (const [key, count] of bMap) {
    const diff = count - (aMap.get(key) ?? 0);
    for (let i = 0; i < diff; i++) removed.push(key);
  }
  if (added.length === 0 && removed.length === 0) {
    return { same: true, detail: `unchanged (${after.length} items)` };
  }
  const parts: string[] = [];
  if (added.length > 0) parts.push(`added: ${added.sort().join(", ")}`);
  if (removed.length > 0) parts.push(`removed: ${removed.sort().join(", ")}`);
  return { same: false, detail: parts.join("; ") };
}

function timedCall(timeoutMs: number): { readonly call: Call; readonly clear: () => void } {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  return {
    call: { signal: ac.signal },
    clear: () => clearTimeout(timer),
  };
}

async function tryMemoryInUse(cloud: Cloud, timeoutMs: number): Promise<number | null> {
  const tc = timedCall(timeoutMs);
  try {
    const mem = await cloud.memoryInUse(tc.call);
    return typeof mem === "number" && Number.isFinite(mem) ? mem : null;
  } catch {
    return null;
  } finally {
    tc.clear();
  }
}

/** The names in a directory are on disk: without that a file that was written, or put in the place of another, may be gone after a crash. */
async function flushed(directory: string): Promise<void> {
  const fh = await open(directory, "r");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function appendLineSynced(filePath: string, record: AttemptRecord): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const fh = await open(filePath, "a", 0o600);
  try {
    await fh.writeFile(`${JSON.stringify(record)}\n`, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await flushed(dirname(filePath));
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  const fh = await open(tmpPath, "w", 0o600);
  try {
    await fh.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmpPath, filePath);
  await flushed(dirname(filePath));
}

/** Stands in for the result of a fork that gave none: it threw, or its process ended. */
function noResult(group: string, fork: string, why: string): ForkResult {
  return {
    version: 1, operation: "unknown", group, fork, outcome: "attention", reached: "planned", cancelled: false, errors: [why], rearms: [], members: [], left: [],
    timings: { total: 0, gated: null, paused: null, pausedByMember: {}, captured: null, active: null, healthy: null },
  };
}

const why = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function checkRequiredEvidenceFiles(
  attemptDir: string,
  requiredFiles: readonly string[] | undefined,
): Promise<string[]> {
  if (!requiredFiles || requiredFiles.length === 0) return [];
  const missing: string[] = [];
  for (const name of requiredFiles) {
    try {
      const text = await readFile(join(attemptDir, name), "utf8");
      if (text.trim() === "") missing.push(name);
      else if (name.endsWith(".json") && !object(JSON.parse(text))) missing.push(`${name} (it is no record)`);
    } catch (error) {
      missing.push((error as NodeJS.ErrnoException).code === "ENOENT" ? name : `${name} (${why(error)})`);
    }
  }
  return missing;
}

/**
 * Which operation of the coordinator an attempt is. Names of forks may be used again, so re-arms are counted by this alone. The note is written twice, each time
 * for good: when the attempt begins, with no operation, and once the coordinator has told its operation, before that asks for anything. So a note without an
 * operation shows that nothing was asked; and an attempt without any note is one of which that is not known, because the note has been lost.
 */
const OPERATION = "operation.json";
export interface Begun { readonly version: 1; readonly attempt: number; readonly fork: string; readonly operation: string | null }

/** Which operation attempt `n` was, as noted before it asked for anything; undefined if there is no note. */
export function attemptOf(outDir: string, n: number): Begun | undefined {
  try {
    return JSON.parse(readFileSync(join(directoryOf(outDir, n), OPERATION), "utf8")) as Begun;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** What is on record of an attempt that was cut short. Without its note nothing is: that it armed nothing is then not known, and is not said. */
async function lostAttempt(directory: string, n: number, group: string, fork: string, none: ForkResult, state: string | undefined): Promise<Remains> {
  if (state === undefined) return { result: none };
  let begun: Begun;
  try {
    begun = JSON.parse(await readFile(join(directory, OPERATION), "utf8")) as Begun;
    if (!object(begun) || begun.version !== 1 || begun.attempt !== n || begun.fork !== fork || (begun.operation !== null && typeof begun.operation !== "string")) throw new Error("it is not that of this attempt");
  } catch (error) {
    return { result: none, unknown: (error as NodeJS.ErrnoException).code === "ENOENT" ? `${OPERATION} is not there: whether this attempt began an operation, and which, is not on record` : `${OPERATION}: ${why(error)}` };
  }
  // The coordinator had not told of an operation when the runner ended, and it asks for nothing before that note is on disk.
  return begun.operation === null ? { result: none } : remains(state, begun.operation, group, fork, none);
}

const directoryOf = (outDir: string, n: number) => join(outDir, "attempts", `attempt-${String(n).padStart(4, "0")}`);

/** What is wrong with the note of which operation this attempt was: no later count can do without it. */
async function begunProblems(directory: string, n: number, fork: ForkResult): Promise<string[]> {
  try {
    const wanted: Begun = { version: 1, attempt: n, fork: fork.fork, operation: fork.operation };
    return canonical(JSON.parse(await readFile(join(directory, OPERATION), "utf8"))) === canonical(wanted) ? [] : [`${OPERATION} is not that of this attempt`];
  } catch (error) {
    return [`missing or unreadable ${OPERATION}: ${why(error)}`];
  }
}

const ofAttempt = (n: number) => `attempts/attempt-${String(n).padStart(4, "0")}`;
/** Every file of the evidence of an attempt, with its SHA-256. The coordinator's own are those of one operation, and are only named once it is at rest: then nothing writes them any more. */
async function digests(outDir: string, n: number, operation: string | undefined, coordinatorState: string | undefined): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  const folder = async (path: string, label: string) => {
    for (const entry of await readdir(path, { withFileTypes: true, recursive: true }).catch(() => [])) {
      const file = join(entry.parentPath, entry.name);
      if (entry.isFile()) found[`${label}${file.slice(path.length)}`] = sha256(await readFile(file));
    }
  };
  await folder(join(outDir, ofAttempt(n)), ofAttempt(n));
  if (coordinatorState !== undefined && operation !== undefined) {
    await folder(join(coordinatorState, "evidence", operation), `coordinator/evidence/${operation}`);
    const journal = await readFile(join(coordinatorState, "operations", `${operation}.json`)).catch(() => undefined);
    if (journal !== undefined) found[`coordinator/operations/${operation}.json`] = sha256(journal);
  }
  return Object.fromEntries(Object.entries(found).sort(([a], [b]) => (a < b ? -1 : 1)));
}
/** The operation of an attempt that is at rest, so that its records are as they stay. */
const atRest = ({ fork, removal }: Pick<AttemptRecord, "fork" | "removal">): string | undefined =>
  (/^op-[0-9a-f]{16}$/.test(fork.operation) && (fork.outcome === "rolled-back" || (fork.outcome === "complete" && removal?.outcome === "removed")) ? fork.operation : undefined);

export interface Recheck {
  readonly outDir: string;
  readonly coordinatorState?: string;
  readonly checks?: Pick<ReliabilityChecks, "judge" | "requiredChecks" | "requiredEvidenceFiles">;
  /** What the process that made the attempts knows of them itself. */
  readonly records?: readonly AttemptRecord[];
  /** The coordinator's directory is that of these attempts alone, so that every operation in it has to be one of theirs. */
  readonly alone?: boolean;
}

/**
 * Judges the evidence of all attempts once more, from what is on disk now: nothing that counted may have been changed, taken away or added since, and every
 * success has to pass all of its checks again. Empty if it is so.
 */
export async function recheck({ outDir, coordinatorState, checks, records: known, alone }: Recheck): Promise<string[]> {
  const problems: string[] = [];
  let records: AttemptRecord[];
  try {
    records = await readAttemptsFile(join(outDir, "attempts.jsonl"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return [why(error)];
    records = [];
  }
  if (known !== undefined && canonical(known) !== canonical(records)) problems.push("attempts.jsonl is not what was written into it");
  for (const r of records) {
    const say = (what: string) => problems.push(`attempt ${r.attempt}: ${what}`), directory = join(outDir, ofAttempt(r.attempt));
    if (!r.success) continue;
    for (const name of await checkRequiredEvidenceFiles(directory, checks?.requiredEvidenceFiles)) say(`missing or unreadable evidence file: ${name}`);
    if (coordinatorState !== undefined) for (const problem of [...await begunProblems(directory, r.attempt, r.fork), ...await coordinatorProblems(coordinatorState, r.fork, true)]) say(`${COORDINATOR_CHECK}: ${problem}`);
    for (const name of checks?.requiredChecks ?? []) if (!r.requiredChecks.includes(name)) say(`check ${name} was not asked for`);
    if (checks?.judge) {
      const again = await checks.judge(r.attempt, directory, r.fork).catch((error: unknown): AttemptCheck[] => [{ name: "judge", ok: false, detail: `it threw: ${why(error)}`, mandatory: true }]);
      for (const problem of [...checkSetProblems(again, checks.requiredChecks), ...again.filter((c) => c.mandatory && !c.ok).map((c) => `check ${c.name}: ${c.detail}`)]) say(problem);
    }
  }
  // Last of all, and quickly: every file of every attempt is still what it was when it was recorded. What is judged above takes its time, and a file may go meanwhile.
  problems.push(...await filesProblems(outDir, coordinatorState, records));
  const folders = (await readdir(join(outDir, "attempts")).catch(() => [])).filter((name) => !records.some((r) => ofAttempt(r.attempt) === `attempts/${name}`));
  if (folders.length > 0) problems.push(`of these attempts there is no record: ${folders.join(", ")}`);
  if (alone && coordinatorState !== undefined) {
    const there = (await readdir(join(coordinatorState, "operations")).catch(() => [])).filter((name) => !name.startsWith(".")), own = new Set(records.map((r) => `${r.fork.operation}.json`));
    const others = there.filter((name) => !own.has(name));
    if (others.length > 0) problems.push(`of these operations there is no attempt: ${others.join(", ")}`);
  }
  return problems;
}

/** Every file of every attempt is what it was when the attempt was recorded: none gone, changed or added. Nothing is judged, so it takes no time to speak of. */
export async function filesProblems(outDir: string, coordinatorState: string | undefined, records: readonly AttemptRecord[]): Promise<string[]> {
  const problems: string[] = [];
  for (const r of records) {
    const now = await digests(outDir, r.attempt, coordinatorState === undefined ? undefined : atRest(r), coordinatorState);
    const other = [...new Set([...Object.keys(r.files), ...Object.keys(now)])].filter((name) => r.files[name] !== now[name]);
    for (const name of other) problems.push(`attempt ${r.attempt}: ${name} ${now[name] === undefined ? "is gone" : r.files[name] === undefined ? "was added" : "was changed"} since it was recorded`);
  }
  return problems;
}

/** An attempt that was begun and never recorded, because its process ended, still counts: it failed. Answers all records. */
export async function recordLost(outDir: string, group: string, forkPrefix: string, simulated: boolean, coordinatorState?: string): Promise<AttemptRecord[]> {
  const path = join(outDir, "attempts.jsonl");
  // A line that was cut when the process ended is no record. It is kept apart, and its attempt counts as one that was not survived.
  const raw = await readFile(path, "utf8").catch(() => ""), end = raw.lastIndexOf("\n") + 1;
  if (end < raw.length) {
    await appendFile(join(outDir, "attempts.torn"), `${raw.slice(end)}\n`, { mode: 0o600 });
    await truncate(path, Buffer.byteLength(raw.slice(0, end)));
  }
  const records = await readAttemptsFile(path).catch((error: unknown): AttemptRecord[] => {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw error;
  });
  while (await stat(directoryOf(outDir, records.length + 1)).then(() => true, () => false)) {
    const n = records.length + 1, reason = "the runner ended during this attempt", name = `${forkPrefix}-${n}`, none = noResult(group, name, reason);
    const { result, unknown } = await lostAttempt(directoryOf(outDir, n), n, group, name, none, coordinatorState);
    const lost = sealed({
      version: 1, attempt: n, startedAt: (await stat(directoryOf(outDir, n))).birthtime.toISOString(), fork: result, checks: [], removal: null,
      inventorySame: false, memory: null, success: false, reasons: [reason, ...(unknown === undefined ? [] : [`its re-arms are not known: ${unknown}`])], consecutive: 0, ...(unknown === undefined ? {} : { unaccounted: unknown }), ...(simulated ? { simulated: true } : {}),
      requiredChecks: [], files: await digests(outDir, n, undefined, coordinatorState),
    }, records.at(-1));
    await appendLineSynced(path, lost);
    records.push(lost);
  }
  return records;
}

/** Writes summary.json again from attempts.jsonl, and from what was found wrong with the evidence behind it. */
export async function writeSummary(outDir: string, required: number, problems: readonly string[] = []): Promise<ReliabilitySummary> {
  const summary = summarizeAttempts(await readAttemptsFile(join(outDir, "attempts.jsonl")), required, problems);
  await writeJsonAtomic(join(outDir, "summary.json"), summary);
  return summary;
}

export async function runReliability(options: ReliabilityOptions): Promise<ReliabilityRunResult> {
  if (options.coordinatorState === undefined && !options.simulated) throw new Error("runReliability needs the coordinator's state directory: a fork without its records cannot count");
  const required = options.required ?? 20;
  const maxAttempts = options.maxAttempts ?? 100;
  const maxDurationMs = options.maxDurationMs ?? 3_600_000;
  const forkPrefix = options.forkPrefix ?? "rel";
  const stopOnFirstFailure = options.stopOnFirstFailure ?? false;
  const handleSigint = options.handleSigint ?? true;
  const callTimeoutMs = options.callTimeoutMs ?? 10_000;

  await mkdir(options.outDir, { recursive: true, mode: 0o700 });
  const attemptsPath = join(options.outDir, "attempts.jsonl");
  const summaryPath = join(options.outDir, "summary.json");

  // Resume numbering cleanly if attempts.jsonl already exists (still validating strictly).
  const records = await recordLost(options.outDir, options.group, forkPrefix, options.simulated === true, options.coordinatorState);
  const operations = new Set(records.filter((r) => r.success).map((r) => r.fork.operation));
  let attempt = records.length;
  let consecutive = records.length > 0 ? records[records.length - 1]!.consecutive : 0;
  let stopRequested = options.signal?.aborted ?? false;

  const onAbort = () => {
    stopRequested = true;
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const onSigint = () => {
    stopRequested = true;
  };
  if (handleSigint) {
    process.on("SIGINT", onSigint);
  }

  const forward = new AbortController();
  const over = options.lastAttemptMs === undefined ? undefined : setTimeout(() => forward.abort(), maxDurationMs + options.lastAttemptMs);
  const sessionStartMs = performance.now(); // not the clock, which may be set
  let stoppedReason: StoppedReason = "max-attempts";

  try {
    while (true) {
      if (consecutive >= required) {
        stoppedReason = "met";
        break;
      }
      if (stopRequested) {
        stoppedReason = "interrupted";
        break;
      }
      if (attempt >= maxAttempts) {
        stoppedReason = "max-attempts";
        break;
      }
      if (performance.now() - sessionStartMs >= maxDurationMs) {
        stoppedReason = "max-duration";
        break;
      }

      attempt += 1;
      const startedAt = new Date().toISOString();
      const attemptDir = directoryOf(options.outDir, attempt), forkName = `${forkPrefix}-${attempt}`;
      await mkdir(attemptDir, { recursive: true, mode: 0o700 });
      // That the attempt has begun, and has no operation so far, is on disk before anything else of it: see `Begun`.
      await flushed(dirname(attemptDir));
      await writeJsonAtomic(join(attemptDir, OPERATION), { version: 1, attempt, fork: forkName, operation: null } satisfies Begun);

      const reasons: string[] = [];
      let beforeInventory: readonly Item[] | null = null;
      {
        const tc = timedCall(callTimeoutMs);
        try {
          beforeInventory = await options.cloud.list(tc.call);
        } catch (err: unknown) {
          reasons.push(`before-inventory read failed: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          tc.clear();
        }
      }

      const memBefore = await tryMemoryInUse(options.cloud, callTimeoutMs);
      let memDuring: number | null = null;

      if (options.checks.beforeFork) {
        const tc = timedCall(callTimeoutMs * 3);
        try {
          await options.checks.beforeFork(attempt, attemptDir, tc.call);
        } catch (err: unknown) {
          reasons.push(`beforeFork failed: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          tc.clear();
        }
      }

      const forkCheckHook = options.checks.forkCheck;
      const wrappedCheck = async (fork: ReadyFork, call: Call): Promise<CheckResult> => {
        memDuring = await tryMemoryInUse(options.cloud, callTimeoutMs);
        if (!forkCheckHook) return { ok: true, detail: "ok" };
        // The coordinator sets no time limit for a caller's check. Without one here a hung command would keep the fork for ever.
        const limit = timedCall(options.checkTimeoutMs ?? 90_000);
        const stop = AbortSignal.any([call.signal, limit.call.signal]);
        let expire!: () => void;
        const expired = new Promise<never>((_, reject) => { expire = () => reject(new Error("the checks of the fork did not end in time")); });
        stop.addEventListener("abort", expire, { once: true });
        try {
          return await Promise.race([forkCheckHook(attempt, attemptDir, fork, { signal: stop }), expired]);
        } finally {
          stop.removeEventListener("abort", expire);
          limit.clear();
        }
      };

      let operation: string | undefined, unaccounted: string | undefined;
      const forkResult = await options.coordinator.fork({
        group: options.group,
        name: forkName,
        check: wrappedCheck,
        // On disk before anything is asked: whoever counts this attempt after a crash goes by the operation, not by the name.
        begun: async (id) => {
          if (operation !== undefined) throw new Error(`the attempt has two operations, ${operation} and ${id}`);
          operation = id;
          await writeJsonAtomic(join(attemptDir, OPERATION), { version: 1, attempt, fork: forkName, operation: id } satisfies Begun);
        },
      }, forward.signal).catch(async (error: unknown): Promise<ForkResult> => {
        const none = noResult(options.group, forkName, `fork gave no result: ${why(error)}`);
        if (options.coordinatorState === undefined) return none;
        // What the coordinator wrote down before it threw is counted even so: how far it came, and its re-arms. It is a failed attempt whatever its records say.
        const { result: found, unknown } = await remains(options.coordinatorState, operation, options.group, forkName, none).catch((e: unknown): Remains => ({ result: none, unknown: why(e) }));
        unaccounted = unknown;
        return found === none ? none : { ...found, outcome: "attention", errors: [...new Set([...found.errors, ...none.errors])] };
      });
      if (options.coordinatorState !== undefined && forkResult.operation !== (operation ?? "unknown")) reasons.push(`the answer is about ${forkResult.operation}, and this attempt began ${operation ?? "no operation"}`);
      if (unaccounted !== undefined) reasons.push(`its re-arms are not known: ${unaccounted}`);

      let removal: RecoverResult | null = null;
      const isForkAttention = forkResult.outcome === "attention";
      if (forkResult.outcome === "complete") {
        removal = await options.coordinator.remove(forkName).catch((error: unknown): RecoverResult => (
          { operation: forkResult.operation, before: "complete", outcome: "attention", actions: [], errors: [`remove gave no result: ${why(error)}`] }));
      }
      reasons.push(...answerProblems(forkResult, removal));

      const isRemovalAttention = removal?.outcome === "attention";
      const isAttention = isForkAttention || isRemovalAttention;

      // Compare inventory after attempt (unless attention prevented safe teardown, still read and report).
      let inventorySame = false;
      {
        const tc = timedCall(callTimeoutMs);
        try {
          const afterInventory = await options.cloud.list(tc.call);
          if (beforeInventory === null) {
            inventorySame = false;
            reasons.push("inventory comparison missing before-attempt snapshot");
          } else {
            const cmp = compareInventory(beforeInventory, afterInventory);
            inventorySame = cmp.same;
            if (!cmp.same) reasons.push(`inventory changed: ${cmp.detail}`);
          }
        } catch (err: unknown) {
          inventorySame = false;
          reasons.push(`after-inventory read failed: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          tc.clear();
        }
      }

      let checks: readonly AttemptCheck[] = [];
      if (!isAttention) {
        const tc = timedCall(callTimeoutMs * 3);
        try {
          checks = await options.checks.afterRemoval(attempt, attemptDir, forkResult, removal, tc.call);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          checks = [{ name: "after-removal-checks", ok: false, detail: `missing or threw: ${msg}`, mandatory: true }];
          reasons.push(`afterRemoval checks threw: ${msg}`);
        } finally {
          tc.clear();
        }
      } else {
        reasons.push("stopped on attention: originals may be paused; run parallax recover");
      }

      if (checks.length === 0 && !isAttention) {
        reasons.push("missing check evidence: no checks reported");
      }

      if (options.coordinatorState !== undefined && forkResult.outcome === "complete" && !isAttention) {
        const problems = [...await begunProblems(attemptDir, attempt, forkResult), ...await coordinatorProblems(options.coordinatorState, forkResult, true)];
        if (operations.has(forkResult.operation)) problems.push(`${forkResult.operation} was counted before`);
        operations.add(forkResult.operation);
        checks = [...checks, { name: COORDINATOR_CHECK, ok: problems.length === 0, detail: problems.join("; ") || "gates, pauses, points, resumes and releases in order on every member", mandatory: true }];
      }

      const requiredChecks = [...new Set([...(options.checks.requiredChecks ?? checks.filter((c) => c.mandatory).map((c) => c.name)), ...(options.coordinatorState === undefined ? [] : [COORDINATOR_CHECK])])];
      if (!isAttention) reasons.push(...checkSetProblems(checks, requiredChecks));
      if (!isAttention && requiredChecks.length === 0) reasons.push("no check is asked for");

      const missingFiles = await checkRequiredEvidenceFiles(attemptDir, options.checks.requiredEvidenceFiles);
      if (missingFiles.length > 0 && !isAttention) {
        reasons.push(`missing or unreadable evidence file(s): ${missingFiles.join(", ")}`);
      }

      for (const c of checks) {
        if (c.mandatory && !c.ok) {
          reasons.push(`check ${c.name}: ${c.detail}`);
        }
      }

      const success = reasons.length === 0;
      consecutive = success ? consecutive + 1 : 0;

      const memory = memBefore !== null && memDuring !== null ? { before: memBefore, during: memDuring } : null;
      const record = sealed({
        version: 1,
        attempt,
        startedAt,
        fork: forkResult,
        checks,
        removal,
        inventorySame,
        memory,
        success,
        reasons,
        consecutive,
        requiredChecks,
        ...(unaccounted === undefined ? {} : { unaccounted }),
        ...(options.simulated ? { simulated: true } : {}),
        files: await digests(options.outDir, attempt, options.coordinatorState === undefined ? undefined : atRest({ fork: forkResult, removal }), options.coordinatorState),
      }, records.at(-1));
      records.push(record);

      // Append and fsync per attempt, then recompute summary.json from attempts.jsonl alone.
      await appendLineSynced(attemptsPath, record);
      const summary = await summarizeAttemptsFile(attemptsPath, required);
      await writeJsonAtomic(summaryPath, summary);
      options.onAttempt?.(record);

      if (isAttention) {
        stoppedReason = "attention";
        break;
      }
      if (consecutive >= required) {
        stoppedReason = "met";
        break;
      }
      if (stopOnFirstFailure && !success) {
        stoppedReason = "first-failure";
        break;
      }
      if (stopRequested) {
        stoppedReason = "interrupted";
        break;
      }
    }
  } finally {
    clearTimeout(over);
    options.signal?.removeEventListener("abort", onAbort);
    if (handleSigint) {
      process.off("SIGINT", onSigint);
    }
  }

  // Everything once more: an attempt that counted and whose evidence is gone or changed by now does not count.
  const problems = await recheck({ outDir: options.outDir, checks: options.checks, records, ...(options.coordinatorState === undefined ? {} : { coordinatorState: options.coordinatorState }) });
  const summary = summarizeAttempts(records, required, problems);
  await writeJsonAtomic(summaryPath, summary);
  return { summary, attemptsPath, summaryPath, stoppedReason, records };
}
