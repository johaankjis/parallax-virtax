// Faults at the level of one request, and the death of the coordinator.
import { cpSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Cloud, Journal } from "../../src/types.ts";
import type { Request } from "./cluster.ts";

export type FaultKind = "refused" | "lost-after" | "lost-before" | "late" | "never" | "slow" | "duplicate" | "lag" | "outage";
export interface Fault { readonly kind: FaultKind; readonly ms: number; hits(request: Request): boolean; fired: boolean }

export interface Where { readonly method: string; readonly member: string; readonly nth: number }
export const where = (w: Where) => `${w.method} ${w.member} #${w.nth}`;

/** A request by method, member and occurrence, counted from the moment this is made. "-" is no member; "*" any. */
export function at(method: string, member = "*", nth = 1): (r: Request) => boolean {
  let seen = 0;
  return (r) => r.method === method && (member === "*" || r.member === member) && ++seen === nth;
}

/** The requests of a log, named as `at` counts them. */
export function places(log: readonly Request[]): Where[] {
  const seen = new Map<string, number>();
  return log.map(({ method, member }) => {
    const nth = (seen.get(`${method} ${member}`) ?? 0) + 1;
    seen.set(`${method} ${member}`, nth);
    return { method, member, nth };
  });
}

export function fault(kind: FaultKind, match: (r: Request) => boolean, ms = 0): Fault {
  const made: Fault = { kind, ms, fired: false, hits: (r) => { const hit = !made.fired && match(r); made.fired ||= hit; return hit; } };
  return made;
}

/** The owner a dead coordinator is given in the copy of its state. */
export const DEAD_PID = 999_999_999;

/**
 * Stands for the coordinator's death. Nothing it asked for is ever answered again and its journal writes never return.
 * Its state is copied at that instant: what the dead one might still write goes to the old directory.
 */
export class Death {
  readonly dead: Promise<string>;
  private gone = false;
  private writes = 0;
  private requests = 0;
  private readonly state: string;
  private settle!: (state: string) => void;
  private abandon!: (error: unknown) => void;
  private readonly at: { readonly journal?: number; readonly request?: number; readonly sent?: boolean };

  /** `journal`: after that many journal writes. `request`: at that request, which is still sent if `sent`. Both count from 1. */
  constructor(state: string, at: { journal?: number; request?: number; sent?: boolean }) {
    this.state = state;
    this.at = at;
    this.dead = new Promise((resolve, reject) => { this.settle = resolve; this.abandon = reject; });
  }

  private die(): void {
    if (this.gone) return;
    this.gone = true;
    // A copy that fails must fail the case, not leave it waiting.
    try { this.settle(successor(this.state)); } catch (error) { this.abandon(error); }
  }

  readonly onJournal = (_journal: Journal): void | Promise<void> => {
    if (this.gone || ++this.writes === this.at.journal) {
      this.die();
      return never();
    }
  };

  wrap(cloud: Cloud): Cloud {
    return new Proxy(cloud, {
      get: (target, key) => {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function" || key === "close") return value;
        return (...args: unknown[]) => {
          if (this.gone) return never();
          const last = ++this.requests === this.at.request;
          if (last && !this.at.sent) { this.die(); return never(); }
          const answer = Reflect.apply(value, target, args) as Promise<unknown>;
          if (last) { answer.catch(() => {}); this.die(); return never(); }
          return new Promise((resolve, reject) => answer.then((v) => { if (!this.gone) resolve(v); }, (e) => { if (!this.gone) reject(e); }));
        };
      },
    });
  }
}

const never = () => new Promise<never>(() => {});

/** A copy of a state directory in which this process's ownership belongs to a process that is gone. */
export function successor(state: string): string {
  const copy = mkdtempSync(join(dirname(state), "state-"));
  for (;;) {
    try { cpSync(state, copy, { recursive: true }); break; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const walk = (directory: string, lock: boolean) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) walk(path, lock || name === "locks");
      else {
        let text = readFileSync(path, "utf8").replace(new RegExp(`("pid"\\s*:\\s*)${process.pid}\\b`, "g"), `$1${DEAD_PID}`);
        if (lock) text = text.replace(new RegExp(`\\b${process.pid}\\b`, "g"), String(DEAD_PID));
        writeFileSync(path, text);
      }
    }
  };
  walk(copy, false);
  return copy;
}
