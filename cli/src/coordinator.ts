/** Groups and their forks. */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as agents from "./agent.ts";
import { Fork, unfit } from "./fork.ts";
import { Halted, LABEL_OPERATION, Operation, reportOf } from "./operation.ts";
import { Cancelled, sleep, text, within } from "./scope.ts";
import { Held, Store, fate, lives, me, mine, seenAlive, type Owner } from "./store.ts";
import {
  CloudError, LIMITS, UsageError, type Cloud, type Coordinator, type ForkRequest, type ForkResult, type ForkStatus, type Group, type Journal, type Limits,
  type MachineView, type Outcome, type RecoverResult, type Setup, type State,
} from "./types.ts";

const NAME = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;
/** The lock over all groups. No group can have this name. */
const EVERY = "_every";
/** Where fork networks come from. */
export const POOL = "10.70.0.0/16";

const named = (what: string, name: string): void => {
  if (!NAME.test(name)) throw new UsageError(`${what} "${name}": use 1 to 40 of a-z, 0-9 and -, without - at the ends`);
};

const reported = (operation: string, doubts: readonly string[]) => {
  const report = reportOf(operation, doubts);
  return report === undefined ? {} : { report };
};
const working = (j: Journal) => `process ${j.owner!.pid} works on ${j.fork}, or it cannot be seen from here whether it has ended; wait for it, or end it, and run parallax recover again ` +
  "(with --take-over if it ran in another container, or before a restart of this machine, and has ended)";
/** Of an owner that cannot be looked up. That it works is not known, and neither that it has ended: both are said, and what the operator can do. */
const unseen = (j: Journal) => `whether process ${j.owner!.pid}, which was working on ${j.fork}, has ended cannot be seen from here: it ran in another container or before a restart of this machine, ` +
  `or /proc cannot be read. Nothing of ${j.fork} is touched, and originals of ${j.group.name} may be paused. If that process has ended, run parallax recover --take-over`;
/** What to do about what cannot be known. */
export const HINT = (fork: string, report?: string) => "A request without an answer may still arrive, at any time: a pause would then pause an original until someone resumes it. " +
  "An original that is reported as not resumed stays as it is: parallax recover --exclusive resumes it, on your word that nobody else pauses the machines of this group. " +
  `Look at the originals; then run: parallax acknowledge ${fork}${report === undefined ? "" : ` ${report}`}`;

/** Refuses every changing call about a protected machine. */
export function guarded(cloud: Cloud, protect: readonly string[]): Cloud {
  if (protect.length === 0) return cloud;
  const changing = new Set<PropertyKey>(["pause", "resume", "capture", "stop", "removeMachine", "removeDisk", "removePoint", "removeNetwork", "agent", "exec"]);
  return new Proxy(cloud, {
    get(target, name) {
      const value = Reflect.get(target, name) as unknown;
      if (typeof value !== "function") return value;
      return (...words: unknown[]) =>
        changing.has(name) && protect.includes(words[0] as string)
          ? Promise.reject(new CloudError("refused", "protected", `${String(words[0])} is protected`))
          : (value as (...w: unknown[]) => unknown).apply(target, words);
    },
  });
}

class Coordinator$ implements Coordinator {
  readonly #setup: Setup;
  readonly #store: Store;
  readonly #limits: Limits;
  readonly #alive: (owner: Owner) => boolean;
  readonly #pool: string;

  constructor(setup: Setup, pool: string) {
    this.#setup = { ...setup, cloud: guarded(setup.cloud, setup.protect ?? []) };
    this.#store = new Store(setup.state);
    this.#limits = { ...LIMITS, ...setup.limits };
    this.#alive = setup.alive ?? lives;
    this.#pool = pool;
  }

  #operation(journal: Journal): Operation {
    // What the groups are made of is never removed: their machines, and the networks these are on.
    const members = [...this.#store.groups(), journal.group].flatMap((g) => [...g.members.map((m) => m.machine), ...(g.network === "" ? [] : [g.network])]);
    return new Operation(this.#setup, this.#store, this.#limits, new Set([...members, ...(this.#setup.protect ?? [])]), journal);
  }

  /** Not at rest, or at rest with something that was never confirmed. */
  #open = (j: Journal): boolean => j.outcome === "running" || j.outcome === "attention";
  #unconfirmed = (j: Journal): boolean => (j.outcome === "rolled-back" || j.outcome === "removed") && j.owned.some((o) => o.state === "asked" || o.inferred);

  /** Its originals may be paused, or their gates shut. */
  #urgent = (j: Journal): boolean => this.#open(j) && (j.pauseAsked || j.generations.some((g) => g.state !== "released"));

  /** Of another process, or another thread of this one, that has not ended for certain. */
  #busy = (j: Journal, alive = this.#alive): boolean => j.owner !== null && alive(j.owner) && !mine(j.owner);

  #admitted(j: Journal): void {
    const why = this.#setup.admit?.(j);
    if (why !== undefined) throw new UsageError(`${j.id}: nothing was touched: ${why}`);
  }

  /** For a moment nobody else changes the names of groups and forks. */
  async #alone<T>(work: () => Promise<T>): Promise<T> {
    let unlock: () => void;
    for (const from = performance.now(); ; await sleep(20)) {
      try {
        unlock = this.#store.lock(EVERY, this.#alive);
        break;
      } catch (error) {
        if (!(error instanceof UsageError) || performance.now() - from > this.#limits.request) throw error;
      }
    }
    try {
      return await work();
    } finally {
      unlock();
    }
  }

  // ------------------------------------------------------------ groups

  async createGroup(name: string, machines: Readonly<Record<string, string>>, cancel?: AbortSignal): Promise<Group> {
    named("group", name);
    const wanted = Object.entries(machines);
    if (wanted.length < 2 || wanted.length > 64) throw new UsageError("a group has 2 to 64 members");
    for (const [member] of wanted) named("member", member);
    const stops = cancel ? [cancel] : [];
    const { cloud } = this.#setup, { request } = this.#limits;
    // One at a time over all groups, or two could take the same machine.
    return this.#alone(async () => {
      if (this.#store.group(name)) throw new UsageError(`group ${name} exists`);
      const all = await within(request, stops, (call) => cloud.machines(call));
      const members = wanted.map(([member, which]) => {
        const found = all.filter((m) => m.id === which || m.name === which);
        if (found.length !== 1) throw new UsageError(`${member}: ${found.length === 0 ? "no machine" : `${found.length} machines`} "${which}"`);
        return { name: member, view: found[0] as MachineView };
      });
      if (new Set(members.map((m) => m.view.id)).size !== members.length) throw new UsageError("a machine is named twice");
      const network = members[0]!.view.nets[0]?.network;
      for (const { name: member, view } of members) {
        if (this.#setup.protect?.includes(view.id)) throw new UsageError(`${member}: ${view.id} is protected`);
        const other = this.#store.groups().find((g) => g.members.some((m) => m.machine === view.id));
        if (other) throw new UsageError(`${member}: ${view.id} is in group ${other.name}`);
        const why = unfit(view, network);
        if (why) throw new UsageError(`${member}: ${why}`);
      }
      const states = await Promise.all(members.map(({ view }) => within(request, stops, (call) => agents.status(cloud, view.id, undefined, call))));
      states.forEach((state, i) => {
        if (state.restore_hook_seen) throw new UsageError(`${members[i]!.name} is itself a fork; forks of forks are not supported`);
      });
      const group: Group = { version: 1, name, network: network!, members: members.map((m) => ({ name: m.name, machine: m.view.id })) };
      this.#store.writeGroup(group);
      return group;
    });
  }

  async removeGroup(name: string): Promise<void> {
    named("group", name);
    const unlock = this.#store.lock(name, this.#alive);
    try {
      if (!this.#store.group(name)) throw new UsageError(`no group ${name}`);
      const busy = this.#store.journals().filter((j) => j.group.name === name && (this.#open(j) || j.outcome === "complete"));
      if (busy.length > 0) throw new UsageError(`group ${name} still has ${busy.map((j) => `${j.fork} (${j.outcome})`).join(", ")}`);
      this.#store.removeGroup(name);
    } finally {
      unlock();
    }
  }

  // ------------------------------------------------------------ forks

  async fork(request: ForkRequest, cancel: AbortSignal = new AbortController().signal): Promise<ForkResult> {
    named("group", request.group);
    named("fork", request.name);
    if (!this.#store.group(request.group)) throw new UsageError(`no group ${request.group}`);
    const unlock = this.#store.lock(request.group, this.#alive);
    try {
      const group = this.#store.group(request.group);
      if (!group) throw new UsageError(`no group ${request.group}`);
      const held = group.members.find((m) => this.#setup.protect?.includes(m.machine));
      if (held) throw new UsageError(`${held.name}: ${held.machine} is protected`);
      // Names are one for all groups. It is taken once the journal is there.
      const journal = await this.#alone(async () => {
        const journals = this.#store.journals();
        const open = journals.find((j) => j.group.name === group.name && this.#open(j));
        if (open) throw new UsageError(`fork ${open.fork} of ${group.name} was not finished; run parallax recover first` + (open.doubts?.length ? `, and then parallax acknowledge ${open.fork}` : ""));
        if (journals.some((j) => j.fork === request.name && (j.outcome === "complete" || this.#open(j)))) throw new UsageError(`fork ${request.name} exists`);
        const id = `op-${randomBytes(8).toString("hex")}`;
        const fresh: Journal = {
          version: 1, id, tag: `parallax-${id}`, group, fork: request.name, startedAt: new Date().toISOString(), owner: me(), state: "planned", outcome: "running",
          network: null, members: [], generations: [], pauseAsked: false, paused: [], owned: [], errors: [], result: null,
        };
        this.#admitted(fresh);
        await this.#store.writeJournal(fresh);
        return fresh;
      });
      return await this.#fork(this.#operation(journal), request, cancel);
    } finally {
      // A lock that cannot be given back is a failure of its own, and is thrown: what the fork came to is in its journal (bench/evidence.ts reads it there).
      unlock();
    }
  }

  async #fork(op: Operation, request: ForkRequest, cancel: AbortSignal): Promise<ForkResult> {
    const j = op.journal, way = new Fork(op, request, this.#pool, cancel);
    const result = (outcome: ForkResult["outcome"], reached: State): ForkResult => ({
      version: 1, operation: j.id, group: j.group.name, fork: j.fork, outcome, reached, cancelled: outcome !== "complete" && cancel.aborted, errors: [...j.errors], rearms: way.rearms,
      members: way.members(), timings: way.timings(), left: outcome === "complete" ? [] : op.left(), ...(outcome !== "complete" && j.doubts?.length ? { doubts: [...j.doubts], ...reported(j.id, j.doubts) } : {}),
    });
    try {
      await op.enter("planned");
      await request.begun?.(j.id);
      await way.run();
      j.outcome = "complete";
      j.owner = null;
      // The whole time is that of the event which says that the fork is complete, not of a clock read beside it: this process may stand still between two readings.
      const total = op.begin("complete"), done = result("complete", "complete");
      j.result = { ...done, timings: { ...done.timings, total } };
      await op.save();
    } catch (error) {
      if (error instanceof Halted) throw error;
      const reached = j.state === "complete" ? "checking" : j.state, ended = j.outcome === "complete";
      Object.assign(j, { state: reached, outcome: "running", owner: me(), result: null });
      j.errors.push(...(error instanceof AggregateError ? error.errors.map(text) : [error instanceof Cancelled ? "cancelled" : text(error)]));
      op.tell("note", "failed", { detail: j.errors.join("; ") });
      // `complete` may be on disk all the same. Before anything of the fork goes the journal has to say that it is no longer so. If it cannot, the fork stays.
      if (ended && !(await op.settleOnDisk())) {
        j.outcome = "attention";
        return (j.result = result("attention", reached));
      }
      // This process sent every request of the operation itself: what it knows of their answers is all there is to know.
      const { errors, doubts } = await op.back(false);
      j.errors.push(...errors);
      const outcome = errors.length + doubts.length > 0 ? "attention" : "rolled-back";
      j.result = result(outcome, reached);
      if ((await op.rest(outcome)) !== outcome) j.result = result("attention", reached);
    }
    this.#keep(op, j.result!);
    // The outcome is on disk, or is `attention`. Without its records the fork does not count, whether or not this can be written.
    if (j.evidenceLost) await op.save().catch(() => {});
    return j.result!;
  }

  #keep(op: Operation, result: ForkResult): void {
    try {
      writeFileSync(join(this.#store.evidence(op.journal.id), "result.json"), JSON.stringify(result, null, 1) + "\n", { mode: 0o600 });
    } catch (error) {
      op.lost("result.json", error);
    }
  }

  /**
   * The fork of this name that is there or not finished; else the last of those before it. The clock may have been set back between them. There can be two for a
   * while, if recovery found something of an older one: then nobody can know which is meant.
   */
  #named(fork: string, ended: (j: Journal) => boolean): Journal | undefined {
    const all = this.#store.journals().filter((j) => j.fork === fork);
    const now = all.filter((j) => j.outcome === "complete" || this.#open(j));
    if (now.length > 1) throw new UsageError(`${now.length} operations named ${fork} are not finished (${now.map((j) => j.id).join(", ")}); run parallax recover first`);
    return now[0] ?? all.findLast(ended);
  }

  async remove(fork: string): Promise<RecoverResult> {
    named("fork", fork);
    const seen = this.#named(fork, (j) => j.outcome === "removed");
    if (!seen) throw new UsageError(`no fork ${fork}`);
    const unlock = this.#store.lock(seen.group.name, this.#alive);
    try {
      const journal = this.#store.journal(seen.id)!;
      this.#store.confirm();
      if (journal.outcome === "removed") return { operation: journal.id, before: "removed", outcome: "removed", actions: [], errors: [] };
      if (this.#busy(journal)) throw new UsageError(working(journal));
      this.#admitted(journal);
      const first = this.#store.journals().find((j) => j.id !== journal.id && j.group.name === journal.group.name && this.#urgent(j));
      if (first) throw new UsageError(`fork ${first.fork} of ${first.group.name} was not finished and its originals may be paused; run parallax recover first` + (first.doubts?.length ? `, and then parallax acknowledge ${first.fork}` : ""));
      return await this.#back(journal);
    } finally {
      unlock();
    }
  }

  /**
   * Rolls back, or removes: whatever the operation still owns goes, and its originals run. What cannot be known keeps it at `attention` whatever is seen
   * and however often this is run. `acknowledge`: the operator has taken note of that; if nothing else is wrong the operation is closed. Their word is about
   * what they were shown: originals that are found paused now have to be those of the report they give. What the journal says was found proves no report.
   */
  async #back(j: Journal, acknowledge?: { readonly report: string | undefined }): Promise<RecoverResult> {
    const op = this.#operation(j), before = j.outcome;
    const goal: Outcome = j.result?.outcome === "complete" ? "removed" : "rolled-back";
    j.owner = me();
    j.outcome = "running";
    // A fork that is up is not touched before the journal says that it is no longer complete. Originals that may be paused do not wait for the storage: the journal
    // says already that the operation is not finished and what may have been asked of them, and the lock keeps others away.
    if (before === "complete") {
      if (!(await op.settleOnDisk())) throw new Error(`nothing was removed: ${j.errors.at(-1)}`);
    } else {
      await op.save().catch((error: unknown) => {
        if (error instanceof Halted) throw error;
        j.evidenceLost = true;
        j.errors.push(`the journal could not be written: ${text(error)}`);
      });
    }
    op.tell("note", "recovery", { detail: `from ${before}, ${j.state}` });
    // Of a fork that was complete every request had its answer. Of every other one this process knows the journal alone.
    const { actions, errors, doubts } = await op.back(before !== "complete");
    j.errors.push(...errors);
    const report = reportOf(j.id, doubts), unseen = acknowledge !== undefined && report !== undefined && report !== acknowledge.report;
    const accepted = acknowledge !== undefined && errors.length === 0 && doubts.length > 0 && !unseen;
    if (accepted) op.acknowledge(doubts);
    if (unseen) actions.push(`not closed: originals are paused, and ${acknowledge.report === undefined ? "the report that says so was not named" : `${acknowledge.report} is not the report that names these`}. Look at them; then acknowledge ${report}`);
    const wanted = errors.length > 0 || (doubts.length > 0 && !accepted) ? "attention" : goal;
    // Before the journal's last writing, which then also says if this could not be written.
    op.tell("note", "recovered", { detail: `${wanted}: ${[...actions, ...errors, ...doubts.map((d) => `${accepted ? "acknowledged" : "not known"}: ${d}`)].join("; ")}` });
    // An end that is not on disk is none, and one that says `attention` is no different: whoever goes by the file sees what was there before.
    const kept = (await op.rest(wanted)) === wanted && op.unwritten === undefined;
    if (op.unwritten !== undefined) errors.push(op.unwritten);
    const closed = accepted && kept;
    return { operation: j.id, before, outcome: j.outcome, actions: closed ? [...actions, ...doubts.map((d) => `acknowledged: ${d}`)] : actions, errors, ...(doubts.length > 0 && !closed ? { doubts, ...reported(j.id, doubts) } : {}) };
  }

  async recover(options: { readonly takeOver?: boolean } = {}): Promise<readonly RecoverResult[]> {
    const results: RecoverResult[] = [];
    // On the caller's word an owner that cannot be looked up from here has ended. One that is seen to run is never taken from.
    const alive = options.takeOver && !this.#setup.alive ? seenAlive : this.#alive;
    if (options.takeOver) {
      for (const name of [EVERY, ...this.#store.groups().map((g) => g.name)]) {
        try {
          this.#store.lock(name, alive)();
        } catch (error) {
          if (!(error instanceof Held)) throw error;
        }
      }
    }
    const all = this.#store.journals().filter((j) => this.#open(j) || this.#unconfirmed(j)), urgent = all.filter(this.#urgent);
    for (const { id, group, outcome } of [...urgent, ...all.filter((j) => !urgent.includes(j))]) {
      let unlock: (() => void) | undefined;
      try {
        unlock = await this.#wait(id, group.name, alive);
        if (!unlock) {
          // Its owner does this itself, if it lives. Of one that cannot be looked up that is not known: nothing is taken from it, and it is said.
          const held = this.#store.journal(id);
          const lost = !this.#setup.alive && held?.owner != null && fate(held.owner) === "unknown";
          results.push({ operation: id, before: outcome, outcome: lost ? "attention" : "running", actions: [], errors: lost ? [unseen(held)] : [] });
          continue;
        }
        const j = this.#store.journal(id)!; // as it is now that nobody else works on it
        if (this.#busy(j, alive)) results.push({ operation: j.id, before: j.outcome, outcome: "attention", actions: [], errors: [working(j)] });
        else if (this.#setup.admit?.(j) !== undefined) results.push({ operation: j.id, before: j.outcome, outcome: "attention", actions: [], errors: [`nothing was touched: ${this.#setup.admit(j)}`] });
        else if (this.#open(j)) results.push(await this.#back(j));
        else if (this.#unconfirmed(j)) {
          const found = await this.#look(j);
          if (found) results.push(found);
        }
      } catch (error) {
        if (error instanceof Halted) {
          unlock?.();
          throw error;
        }
        // One that cannot be put right does not keep the others waiting.
        results.push({ operation: id, before: outcome, outcome: "attention", actions: [], errors: [text(error)] });
      }
      try {
        unlock?.();
      } catch (error) {
        results.push({ operation: id, before: outcome, outcome: "attention", actions: [], errors: [`the lock of group ${group.name} could not be given back: ${text(error)}`] });
      }
    }
    this.#store.confirm(); // last, so that storage which fails does not keep originals paused
    return results;
  }

  async acknowledge(fork: string, report?: string): Promise<RecoverResult> {
    named("fork", fork);
    const nothing = () => new UsageError(`fork ${fork} has nothing to acknowledge: no unfinished operation has this name`);
    const seen = this.#named(fork, () => false);
    if (!seen || !this.#open(seen)) throw nothing();
    const unlock = this.#store.lock(seen.group.name, this.#alive);
    try {
      const journal = this.#store.journal(seen.id)!;
      this.#store.confirm();
      if (!this.#open(journal)) throw nothing();
      if (this.#busy(journal)) throw new UsageError(working(journal));
      this.#admitted(journal);
      return await this.#back(journal, { report });
    } finally {
      unlock();
    }
  }

  /** The group's lock, or nothing if whoever holds it works on this very operation. Others end soon, and may not know that originals are waiting. */
  async #wait(id: string, group: string, alive = this.#alive): Promise<(() => void) | undefined> {
    for (const until = performance.now() + this.#limits.recovery; ; await sleep(this.#limits.poll)) {
      try {
        return this.#store.lock(group, alive);
      } catch (error) {
        if (!(error instanceof Held)) throw error;
        if (error.by(this.#store.journal(id)!.owner)) return undefined;
        if (performance.now() >= until) throw error;
      }
    }
  }

  /** Looks once more for things whose making was never answered. */
  async #look(j: Journal): Promise<RecoverResult | undefined> {
    const { cloud } = this.#setup;
    try {
      const there = await within(this.#limits.request, [], (call) => cloud.list(call));
      return there.some((item) => item.tags.includes(j.tag) || item.labels[LABEL_OPERATION] === j.id) ? await this.#back(j) : undefined;
    } catch (error) {
      // The journal stays as it is: nothing is known to be wrong, only that it could not be looked at.
      return { operation: j.id, before: j.outcome, outcome: "attention", actions: [], errors: [`whether something was made after all could not be seen: ${text(error)}`] };
    }
  }

  async list(): Promise<readonly Journal[]> {
    return this.#store.journals();
  }

  async status(fork: string): Promise<ForkStatus> {
    named("fork", fork);
    const j = this.#named(fork, () => true);
    if (!j) throw new UsageError(`no fork ${fork}`);
    const { cloud } = this.#setup, { request } = this.#limits, generation = j.generations.at(-1)?.id;
    const members = await Promise.all(j.group.members.map(async ({ name }) => {
      const machine = j.owned.findLast((o) => o.key === `machine-${name}`)?.id ?? null, address = j.members.find((m) => m.name === name)?.new ?? "";
      const missing = { name, machine, phase: "missing" as const, ready: false };
      if (machine === null) return missing;
      try {
        const { phase } = await within(request, [], (call) => cloud.machine(machine, call));
        const view = phase !== "running" || generation === undefined ? undefined
          : await within(request, [], (call) => agents.status(cloud, machine, generation, call)).catch(() => undefined);
        return { name, machine, phase, ready: view !== undefined && agents.active(view, generation!, address) };
      } catch (error) {
        if (error instanceof CloudError && error.kind === "missing") return missing;
        throw error;
      }
    }));
    return { operation: j.id, group: j.group.name, fork, outcome: j.outcome, state: j.state, members };
  }
}

export function coordinator(setup: Setup, pool: string = POOL): Coordinator {
  return new Coordinator$(setup, pool);
}
