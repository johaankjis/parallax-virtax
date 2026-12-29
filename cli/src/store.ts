/** Files of the state directory: groups, journals, locks, evidence. */
import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { open, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { UsageError, type Event, type Group, type Journal } from "./types.ts";

export type Owner = NonNullable<Journal["owner"]>;

export const stateDirectory = (): string => process.env["PARALLAX_STATE"] || join(homedir(), ".local/state/parallax");

/** What the system says of processes. Tests give another to stand for a /proc that cannot be read. */
export interface Processes {
  /** The boot and the process namespace this process is in: a process ID means something within both only. Throws if it cannot be read. */
  place(): string;
  /** Throws as `kill(pid, 0)` does: `ESRCH` if there is no such process here. */
  probe(pid: number): void;
  /** `/proc/PID/stat`. Throws if it cannot be read. */
  stat(pid: number): string;
}

export const PROCESSES: Processes = {
  place: () => {
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), space = readlinkSync("/proc/self/ns/pid").trim();
    if (!/^\S+$/.test(boot) || !/^\S+$/.test(space)) throw new Error("the boot or the process namespace has no name");
    return `${boot} ${space}`;
  },
  probe: (pid) => void process.kill(pid, 0),
  stat: (pid) => readFileSync(`/proc/${pid}/stat`, "utf8"),
};

const gone = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ESRCH";
/** The state and the start time in `/proc/PID/stat`, whose second field may hold anything. */
const fields = (stat: string): string[] => stat.slice(stat.lastIndexOf(")") + 2).split(" ");

/**
 * What became of the process that wrote an owner. `ended` is said only if the system says so: there is no process of that number here, or it is another one.
 * `unknown` whenever that cannot be read, and for an owner of another boot or another process namespace: its process is not to be found from here, which is
 * not the same as its having ended. Nothing may be taken from an owner that is not `ended`.
 */
export function fate(owner: Owner, processes: Processes = PROCESSES): "alive" | "ended" | "unknown" {
  // This very process, in whichever of its threads, lives: whatever can be read of it just now.
  if (processes === PROCESSES && self !== undefined && owner.pid === self.pid && owner.started === self.started) return "alive";
  const [, place, ticks] = /^(\S+ \S+) (\d+)$/.exec(owner.started) ?? [];
  if (place === undefined || ticks === undefined || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return "unknown";
  try {
    if (processes.place() !== place) return "unknown";
  } catch {
    return "unknown";
  }
  const probe = (): "gone" | "there" | "unclear" => {
    try {
      processes.probe(owner.pid);
      return "there";
    } catch (error) {
      // No permission to signal it still means that it is there.
      return gone(error) ? "gone" : (error as NodeJS.ErrnoException).code === "EPERM" ? "there" : "unclear";
    }
  };
  const first = probe();
  if (first !== "there") return first === "gone" ? "ended" : "unknown";
  try {
    const [state, ...rest] = fields(processes.stat(owner.pid)), born = rest[18] ?? "";
    if (state === "Z" || state === "X") return "ended";
    return born === ticks ? "alive" : /^\d+$/.test(born) ? "ended" : "unknown";
  } catch {
    // It may have ended between the two looks. A /proc that hides it, or cannot be read, says nothing.
    return probe() === "gone" ? "ended" : "unknown";
  }
}

const CONTEXT = randomBytes(8).toString("hex");
let self: Owner | undefined;

/** This process, as others can look it up. Without that nobody could tell later whether it has ended: then nothing is begun. */
export function me(processes: Processes = PROCESSES): Owner {
  if (self && processes === PROCESSES) return self;
  let started: string;
  try {
    const ticks = fields(processes.stat(process.pid))[19];
    if (!/^\d+$/.test(ticks ?? "")) throw new Error("no start time");
    started = `${processes.place()} ${ticks}`;
  } catch (error) {
    throw new UsageError(`this process cannot tell which process it is (${error instanceof Error ? error.message : String(error)}); parallax needs /proc for that, and changes nothing without it`);
  }
  const owner = { pid: process.pid, started, context: CONTEXT };
  if (processes === PROCESSES) self = owner;
  return owner;
}
export const mine = (owner: Owner): boolean => owner.context === CONTEXT;
/** Unless it has ended for certain. */
export const lives = (owner: Owner): boolean => fate(owner) !== "ended";
/** For whoever says that an owner which cannot be looked up from here has ended: only one that is seen to run counts as living. */
export const seenAlive = (owner: Owner): boolean => fate(owner) === "alive";

const same = (a: Owner | null, b: Owner | null): boolean => a !== null && b !== null && a.pid === b.pid && a.started === b.started && a.context === b.context;

/** Somebody else has the lock. */
export class Held extends UsageError {
  readonly holder: Owner | null;
  constructor(message: string, holder: Owner | null) {
    super(message);
    this.holder = holder;
  }
  by(owner: Owner | null): boolean {
    return same(this.holder, owner);
  }
}

const absent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";
const taken = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "EEXIST";

function flush(directory: string): void {
  const fd = openSync(directory, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeNew(path: string, text: string): string {
  const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return temporary;
}

/** The whole file or the one before it, also after a crash. */
export function replace(path: string, value: unknown): void {
  renameSync(writeNew(path, JSON.stringify(value, null, 1) + "\n"), path);
  flush(dirname(path));
}

/** The same, without holding up what else goes on: originals may be paused meanwhile. Not for two writers of one file at once. */
async function replaceMeanwhile(path: string, value: unknown): Promise<void> {
  const text = JSON.stringify(value, null, 1) + "\n", temporary = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}`);
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(text);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
  const directory = await open(dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function read<T>(path: string): T | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
  const value = JSON.parse(text) as T & { version?: unknown };
  if (value.version !== 1) throw new Error(`${path} was written by another version of parallax`);
  return value;
}

export class Store {
  readonly root: string;
  constructor(root: string) {
    this.root = root;
    for (const name of ["", "groups", "operations", "locks", "evidence"]) mkdirSync(join(root, name), { recursive: true, mode: 0o700 });
  }

  group(name: string): Group | undefined {
    return read<Group>(join(this.root, "groups", `${name}.json`));
  }
  groups(): Group[] {
    return this.#all<Group>("groups");
  }
  writeGroup(group: Group): void {
    replace(join(this.root, "groups", `${group.name}.json`), group);
  }
  removeGroup(name: string): void {
    unlinkSync(join(this.root, "groups", `${name}.json`));
    flush(join(this.root, "groups"));
  }

  journal(id: string): Journal | undefined {
    return read<Journal>(join(this.root, "operations", `${id}.json`));
  }
  /** Oldest first. */
  journals(): Journal[] {
    return this.#all<Journal>("operations").sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
  }
  /** What the journals say now stays so, also if the writer of one could not make sure of it. Throws if that is not possible. */
  confirm(): void {
    flush(join(this.root, "operations"));
  }
  writeJournal(journal: Journal): Promise<void> {
    return replaceMeanwhile(join(this.root, "operations", `${journal.id}.json`), journal);
  }

  evidence(id: string): string {
    const path = join(this.root, "evidence", id);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return path;
  }
  event(event: Event): void {
    appendFileSync(join(this.evidence(event.operation), "events.jsonl"), JSON.stringify(event) + "\n", { mode: 0o600 });
  }

  #all<T>(folder: string): T[] {
    return readdirSync(join(this.root, folder))
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .flatMap((name) => read<T>(join(this.root, folder, name)) ?? []);
  }

  /**
   * Takes the group's lock or throws UsageError. Locks are numbered files, each made in one step with its owner in it, and only the
   * highest counts. Letting go writes the next one, without an owner. So of two that find a dead owner only one can follow it.
   */
  lock(group: string, alive: (owner: Owner) => boolean): () => void {
    const directory = join(this.root, "locks");
    const numbers = () =>
      readdirSync(directory)
        .filter((name) => name.startsWith(`group-${group}.`))
        .map((name) => Number(name.slice(`group-${group}.`.length)))
        .sort((a, b) => b - a);
    const path = (n: number) => join(directory, `group-${group}.${n}`);
    const put = (n: number, owner: Owner | null): boolean => {
      const temporary = writeNew(path(n), JSON.stringify({ version: 1, owner }));
      try {
        linkSync(temporary, path(n));
      } catch (error) {
        if (taken(error)) return false;
        throw error;
      } finally {
        unlinkSync(temporary);
      }
      flush(directory);
      return numbers()[0] === n;
    };
    const busy = (holder: Owner | null) => new Held(`another parallax process is working on ${group.startsWith("_") ? "a group" : `group ${group}`}` +
      (holder && fate(holder) === "unknown" ? ` (process ${holder.pid}; whether it has ended cannot be seen from here: if it ran in another container or before a restart, and has ended, run parallax recover --take-over)` : ""), holder);
    for (let tries = 0; tries < 10; tries += 1) {
      const last = numbers()[0] ?? 0;
      const held = last === 0 ? undefined : read<{ version: 1; owner: Owner | null }>(path(last));
      if (last !== 0 && held === undefined) continue; // tidied away meanwhile: look again
      if (held?.owner && alive(held.owner)) throw busy(held.owner);
      if (!put(last + 1, me())) continue;
      for (const old of numbers()) if (old <= last) this.#forget(path(old));
      let open = true;
      return () => {
        if (!open) return;
        open = false;
        if (put(last + 2, null)) this.#forget(path(last + 1));
      };
    }
    throw busy(null);
  }

  #forget(path: string): void {
    try {
      unlinkSync(path);
    } catch (error) {
      if (!absent(error)) throw error;
    }
  }
}
