/** One operation: its journal, its requests, and the way back. The way forward is in fork.ts. */
import { createHash } from "node:crypto";
import type { GuestServiceStatus } from "../../agent/interface.ts";
import * as agents from "./agent.ts";
import { Cancelled, sleep, text, together, values, within } from "./scope.ts";
import type { Store } from "./store.ts";
import {
  CloudError, type Call, type Cloud, type Event, type Item, type Journal, type Kind, type Limits, type MachineView, type Mark, type Member, type Outcome, type Owned, type Setup,
  type State,
} from "./types.ts";

export const LABEL_OPERATION = "parallax-operation", LABEL_KEY = "parallax-key", SERVICE = "parallax-agent";
/** After a first failure, how long requests to the other members may still take, at most. */
const GRACE = 1_000;
/** How often a writing is tried before it counts as failed. */
const TRIES = 5;
/** Machines go first, networks last. */
const ORDER: readonly Kind[] = ["machine", "disk", "point", "network"];

/** The journal could not be written, or its writer is taken for dead: nothing more may be asked for. */
export class Halted extends Error {
  override name = "Halted";
}

/** A machine's phase, and where it is being taken if that is another. */
export const shown = (view: MachineView): string => `${view.phase}${view.wanted === view.phase ? "" : `, wanted ${view.wanted}`}`;

/** The doubt about an original that is paused, or about to be, and whose pause is not this run's to end: another run asked for it, or nobody knows who, or the claim was used. */
const leftPaused = (member: Member, how: string) =>
  `original ${member.name} (${member.machine}) is ${how}, and this run of parallax has no claim to that pause: only the run that asked for a pause and had its answer may end it, and once: it is not resumed`;
const LEFT_PAUSED = /^original \S+ \((\S+)\) is .*: it is not resumed$/;
/**
 * What names the paused originals that these doubts report, for whoever is to acknowledge them; undefined if they report none. It is only to be had by
 * reading a report that names the same originals of the same operation, so giving it shows that the report arrived.
 */
export function reportOf(operation: string, doubts: readonly string[]): string | undefined {
  const machines = doubts.flatMap((d) => LEFT_PAUSED.exec(d)?.[1] ?? []).sort();
  return machines.length === 0 ? undefined : createHash("sha256").update([operation, ...machines].join(" ")).digest("hex").slice(0, 8);
}

/** A request about an original that this process sent, and that has no answer. */
interface Unanswered {
  readonly what: "arm" | "pause" | "resume";
  readonly member: string;
  readonly generation?: string;
}

/** What one pass over the originals found of one of them. */
interface Seen {
  /** Read as running, and meant to. */
  runs: boolean;
  /** How it was seen, if it is paused or about to be and this run has no claim to that. It was left as it is. */
  left: string | undefined;
  /** By generation, once no gate of it is held: whether the agent knows the generation, which only an Arm that arrived can have told it. */
  readonly gates: Map<string, boolean>;
}

/**
 * What the way back did; what it could not do, where running it again may help; and what cannot be known: requests without an answer, and originals that
 * are paused without an answer saying that this operation paused them. Virtax has no way to ask what became of a request, to take one back or to make it
 * void, and a pause has no name on it. Doubts are not errors of the way back, and it never drops one because time has passed.
 */
export interface Back {
  readonly actions: string[];
  readonly errors: string[];
  readonly doubts: string[];
}

export class Operation {
  readonly journal: Journal;
  readonly cloud: Cloud;
  readonly store: Store;
  readonly limits: Limits;
  /** What the group and the protected list hold: never removed. */
  readonly kept: ReadonlySet<string>;
  readonly #setup: Setup;
  readonly #began = performance.now();
  #writing: Promise<void> = Promise.resolve();
  #halted: Halted | undefined;
  /** Journal writes may fail on the way back: originals are more important. */
  #lenient = false;
  /** Why the journal's last state is not on disk, if it is not: whoever goes by the file sees the one before. */
  unwritten: string | undefined;
  /**
   * All this process knows of the fate of its own requests about the originals, and nobody else knows more: these had no answer. One leaves the set only by its
   * own answer. What another process asked is not here at all: of that only the journal speaks, which is written before a request and so says what may have been
   * asked, never what was answered.
   */
  readonly #unanswered = new Set<Unanswered>();
  /**
   * When the answer to this run's pause of a member came. What was read of the member before that says nothing of the pause. Of what is only in the journal a
   * later run does not know how it ended: something may have been seen, or asked, that could not be written. So a claim to a pause is never taken over.
   */
  readonly #answered = new Map<string, number>();
  /**
   * Members whose resume, the one that their claim allows, had the cluster's clear no, with what it said. Such a no shows that the resume did nothing, so the
   * claim is had again: for one further resume, and no more. Known to this run alone, like the claim itself.
   */
  readonly #refused = new Map<string, string>();
  /** Members whose one further resume had the cluster's clear no as well, with what both said. Nothing more is asked on their claim: they are an error. */
  readonly #twice = new Map<string, string>();
  /**
   * Members whose resume was not sent because it could not be written down first, with what was said of that. Without the caller's word that nobody else pauses
   * these machines, this run asks nothing more about their pause, also not once the storage works again: they stay paused, and are an error.
   */
  readonly #unrecorded = new Map<string, CloudError>();
  /** When a request that must not arrive unnoticed was last given up without an answer. */
  #gaveUp = 0;
  /** The IDs that are on disk for certain. Nothing else is removed: a successor that does not know what went would look for it again, and find another's. */
  #recorded: ReadonlySet<string>;

  constructor(setup: Setup, store: Store, limits: Limits, kept: ReadonlySet<string>, journal: Journal) {
    this.#setup = setup;
    this.cloud = setup.cloud;
    this.store = store;
    this.limits = limits;
    this.kept = kept;
    this.journal = journal;
    this.#recorded = new Set(journal.owned.flatMap((o) => o.id ?? [])); // it is new, or was read from the disk
  }

  elapsed(): number {
    return Math.round((performance.now() - this.#began) * 10) / 10;
  }

  // ------------------------------------------------------------ evidence and journal

  tell(type: Event["type"], what: string, more: Partial<Event> = {}): number {
    const event: Event = { v: 1, at: new Date().toISOString(), ms: this.elapsed(), operation: this.journal.id, state: this.journal.state, type, what, ...more };
    // An original is not left paused for evidence that is missing, but nobody may count this fork.
    try {
      this.store.event(event);
    } catch {
      this.journal.evidenceLost = true;
    }
    try {
      this.#setup.onEvent?.(event);
    } catch { /* the listener's own affair */ }
    return event.ms;
  }
  lost(what: string, error: unknown): void {
    this.journal.evidenceLost = true;
    this.tell("note", `${what} could not be written`, { detail: text(error) });
  }

  /** On disk before it answers. Writes are one after another, each with the newest contents. `strict`: a failure is thrown on the way back too. */
  save(strict = false): Promise<void> {
    this.#writing = this.#writing.then(async () => {
      if (this.#halted) throw this.#halted;
      const ids = this.journal.owned.flatMap((o) => o.id ?? []);
      try {
        await this.store.writeJournal(this.journal);
        this.#recorded = new Set(ids);
      } catch (error) {
        if (strict || !this.#lenient) throw error;
        this.journal.evidenceLost = true;
        this.journal.errors.push(`the journal could not be written: ${text(error)}`);
        return;
      }
      try {
        await this.#setup.onJournal?.(structuredClone(this.journal));
      } catch (error) {
        throw (this.#halted = new Halted(text(error)));
      }
    });
    const written = this.#writing;
    this.#writing = written.catch(() => {});
    return written;
  }

  async enter(state: State): Promise<void> {
    this.begin(state);
    await this.save();
  }
  /** Without a writing of its own: the next one, which comes before any request, has it. Answers when the event says that it was. */
  begin(state: State): number {
    this.journal.state = state;
    return this.tell("state", state);
  }

  // ------------------------------------------------------------ requests

  /** One request, once, with its time limit. `said`: what of a good answer is worth keeping in the events. */
  async ask<T>(what: string, about: { member?: string; id?: string }, ms: number, stops: readonly AbortSignal[], work: (call: Call) => Promise<T>, said?: (answer: T) => string): Promise<T> {
    if (this.#halted) throw this.#halted;
    const start = performance.now();
    const took = () => Math.round((performance.now() - start) * 10) / 10;
    try {
      const answer = await within(ms, stops, work);
      this.tell("call", what, { ...about, outcome: "ok", took: took(), ...(said ? { detail: said(answer) } : {}) });
      return answer;
    } catch (error) {
      const failure = error instanceof CloudError ? error : new CloudError("unknown", "error", text(error));
      this.tell("call", what, { ...about, outcome: failure.kind, took: took(), detail: `${failure.code}: ${failure.message}` });
      throw new CloudError(failure.kind, failure.code, `${what}${about.member ? ` ${about.member}` : ""}: ${failure.message}`);
    }
  }

  /**
   * A request that must not arrive unnoticed: the Arm, the pause or the resume of an original, or the making of a thing. It is not begun after a stop, and then
   * that is a clear no. Once begun, only its answer or its own time limit ends it: a caller who gives up earlier, or a failure next to it, would turn an answer
   * that is on its way into a request of which nobody knows what became. Without an answer it is `noted` until this process ends.
   */
  async claim<T>(what: string, about: { member?: string; id?: string }, ms: number, stops: readonly AbortSignal[], work: (call: Call) => Promise<T>, noted?: Unanswered): Promise<T> {
    if (this.#halted) throw this.#halted;
    if (stops.some((s) => s.aborted) || ms <= 0) {
      const why = ms <= 0 ? "no time was left to ask it" : "given up before it was asked";
      this.tell("call", what, { ...about, outcome: "refused", took: 0, detail: `not-sent: ${why}` });
      throw new CloudError("refused", "not-sent", `${what}${about.member ? ` ${about.member}` : ""}: ${why}`);
    }
    if (noted) this.#unanswered.add(noted);
    try {
      const answer = await this.ask(what, about, ms, [], work);
      if (noted) this.#unanswered.delete(noted);
      return answer;
    } catch (error) {
      // A clear no is an answer too. Everything else leaves it noted.
      if (error instanceof Halted || (error instanceof CloudError && error.kind !== "unknown")) {
        if (noted) this.#unanswered.delete(noted);
      } else this.#gaveUp = performance.now();
      throw error;
    }
  }

  /**
   * Asks for the pause of an original. A good answer says that the cluster took the request: whether the machine is paused has to be read. That answer is
   * also all that can ever show a pause to be this operation's, so the member is listed in the journal by it, and by nothing else.
   */
  async pause(member: Member, ms: number, stops: readonly AbortSignal[]): Promise<void> {
    await this.claim("pause", { member: member.name, id: member.machine }, ms, stops, (call) => this.cloud.pause(member.machine, call), { what: "pause", member: member.name });
    this.#answered.set(member.name, performance.now());
    const paused = (this.journal.paused ??= []);
    if (!paused.includes(member.name)) paused.push(member.name);
  }

  /**
   * Reads an original. One that is meant to run after its pause was answered is no longer paused by this operation, whoever resumed it: what was answered is
   * not applied a second time. If it is paused after that, somebody else paused it.
   */
  async original(member: Member, until: number, stops: readonly AbortSignal[]): Promise<MachineView> {
    const began = performance.now();
    const view = await this.read("read original", { member: member.name, id: member.machine }, until, stops, (call) => this.cloud.machine(member.machine, call), shown);
    const paused = this.journal.paused;
    if (view.wanted === "running" && paused?.includes(member.name) && (this.#answered.get(member.name) ?? 0) <= began) {
      this.journal.paused = paused.filter((name) => name !== member.name);
    }
    return view;
  }

  /**
   * Whether an original that is paused may be resumed: this very run had the answer to its pause, has not used it, and did not fail to write its use down; or the
   * caller's word is that nobody else pauses it.
   */
  #claims(member: Member): boolean {
    const own = this.#answered.has(member.name) && this.journal.paused?.includes(member.name) === true && !this.#unrecorded.has(member.name);
    return own || (this.#setup.exclusive === true && this.journal.pauseAsked);
  }

  /**
   * Asks for the resume of originals. Whether they run has to be read. A claim to a pause ends here, on disk, before the resume it allows is sent: once that has
   * begun nobody can say whose pause is seen next. What comes back says whether anything more may be asked on that claim:
   *  - No answer, by a time limit, a lost connection or anything else that is not a clear no: nothing more. The request may still arrive, at any time.
   *  - The cluster's clear no: the resume did nothing, and the claim is had again, for ONE further resume. That one is named in the journal (`retried`), on disk,
   *    before it is sent, and after it the claim has ended, whatever comes back. `#run` asks it only if a read begun after the no still shows the pause.
   *  - The no that says the machine is not paused: nothing more. The pause that the claim was about is not what is there.
   * A resume that cannot be written down first is not sent. Without the caller's word that nobody else pauses these machines nothing more is then asked on that
   * claim either, also not once the storage works again: the original stays paused and is an error, until an operator resumes it. With that word the writing is
   * tried again, a few times (`#run`).
   */
  async resume(members: readonly Member[], ms: number, stops: readonly AbortSignal[]): Promise<void> {
    if (this.#halted) throw this.#halted;
    const j = this.journal, names = members.map((m) => m.name).join(", ");
    const none = members.filter((m) => !this.#claims(m));
    if (none.length > 0) throw new CloudError("refused", "not-claimed", `resume ${none.map((m) => m.name).join(", ")}: this run has no claim to the pause`);
    if (ms <= 0 || stops.some((s) => s.aborted)) throw new CloudError("refused", "not-sent", `resume ${names}: given up before it was asked`);
    const given = members.filter((m) => j.paused?.includes(m.name)).map((m) => m.name);
    // Those among them whose resume the cluster clearly refused: this is their one further resume.
    const second = given.filter((name) => this.#refused.has(name));
    const again = (name: string) => void (j.paused = [...(j.paused ?? []).filter((n) => n !== name), name]);
    if (given.length > 0) {
      j.paused = j.paused!.filter((name) => !given.includes(name));
      if (second.length > 0) j.retried = [...(j.retried ?? []), ...second];
      try {
        await this.save(true);
      } catch (error) {
        if (error instanceof Halted) throw error;
        // Nothing was sent: the journal says again what is so.
        given.forEach(again);
        if (second.length > 0 && (j.retried = j.retried!.filter((name) => !second.includes(name))).length === 0) delete j.retried;
        const what = second.length > 0 ? `the one further resume of ${second.join(", ")} after the cluster's clear no` : "the end of the claim to the pause";
        const word = this.#setup.exclusive === true;
        const unsent = new CloudError("refused", "not-recorded",
          `resume ${names}: not asked, because ${what} could not be written: ${text(error)}${word ? "" : "; what is paused stays paused, and this run does not try again"}`);
        if (!word) for (const name of given) this.#unrecorded.set(name, unsent);
        throw unsent;
      }
    }
    // From here no stop is heeded: a claim that is given up and not used would leave the original paused.
    values(await Promise.allSettled(members.map(async (m) => {
      const further = second.includes(m.name);
      if (further) this.tell("note", "resume once more", { member: m.name, id: m.machine, detail: `after the cluster's clear no: ${this.#refused.get(m.name)}` });
      try {
        await this.claim("resume", { member: m.name, id: m.machine }, ms, [], (call) => this.cloud.resume(m.machine, call), { what: "resume", member: m.name });
      } catch (error) {
        if (given.includes(m.name) && error instanceof CloudError && error.kind === "refused" && error.code !== "wrong-phase") {
          // A no that leaves the pause as it was. Only the first of the two resumes gives the claim back; after the second nothing more is asked on it.
          // What was never sent is no answer of the cluster, and is not counted as one.
          const no = `${error.code}: ${error.message}`, sent = error.code !== "not-sent";
          if (!further) again(m.name);
          if (sent && further) this.#twice.set(m.name, `${this.#refused.get(m.name)}; then ${no}`);
          else if (sent) this.#refused.set(m.name, no);
        }
        throw error;
      }
    })));
  }

  /** A read, repeated while it has no answer, until `until` or a stop. */
  async read<T>(what: string, about: { member?: string; id?: string }, until: number, stops: readonly AbortSignal[], work: (call: Call) => Promise<T>, said?: (answer: T) => string): Promise<T> {
    for (let pause = this.limits.poll; ; pause = Math.min(pause * 2, 2_000)) {
      try {
        return await this.ask(what, about, Math.min(this.limits.request, Math.max(1, until - performance.now())), stops, work, said);
      } catch (error) {
        if (!(error instanceof CloudError) || error.kind !== "unknown" || stops.some((s) => s.aborted) || performance.now() + pause >= until) throw error;
      }
      await sleep(pause, ...stops);
    }
  }

  /** The same for all, at once; the first failure soon ends the others. */
  async all<A, B>(items: readonly A[], stops: readonly AbortSignal[], work: (item: A, stops: readonly AbortSignal[]) => Promise<B>): Promise<B[]> {
    return values(await together(items, Math.min(GRACE, this.limits.request), (item, stop) => work(item, [...stops, stop])));
  }

  /**
   * Makes things: in the journal as asked, then the requests, each sent once, then their IDs. What was asked and has no answer stays `asked`. A key is used
   * once in an operation, also if what it was for was refused. If the first writing fails nothing is sent, and nothing is looked for later.
   */
  async make<A, B>(kind: Kind, items: readonly { readonly key: string; readonly about: { member?: string }; readonly item: A }[], ms: number, stops: readonly AbortSignal[],
    work: (item: A, mark: Mark, call: Call) => Promise<B>, id: (made: B) => string): Promise<B[]> {
    if (stops.some((s) => s.aborted)) throw new Cancelled("cancelled");
    if (new Set(items.map((i) => i.key)).size !== items.length) throw new Error(`two of these have the same key: ${items.map((i) => i.key).join(", ")}`);
    const before = items.find((i) => this.journal.owned.some((o) => o.key === i.key));
    if (before) throw new Error(`the key ${before.key} was used before in this operation`);
    const entries: Owned[] = items.map(({ key }) => ({ key, kind, id: null, state: "asked" }));
    this.journal.owned.push(...entries);
    try {
      await this.save(true);
    } catch (error) {
      if (error instanceof Halted) throw error;
      for (const entry of entries) entry.state = "gone"; // never sent, whatever the disk says now: it is told so at once, and again on the way back
      await this.save().catch(() => {});
      throw error;
    }
    const all = await Promise.allSettled(items.map(async ({ key, about, item }) => {
      const entry = entries.find((e) => e.key === key)!;
      try {
        const made = await this.claim(`make ${kind}`, about, ms, stops, (call) => work(item, this.mark(key), call));
        entry.id = id(made);
        entry.state = "made";
        this.tell("note", "made", { ...about, id: entry.id, detail: key });
        return made;
      } catch (error) {
        if (error instanceof CloudError && error.kind !== "unknown") entry.state = "gone"; // a clear no, or never sent: it was not made and will not be
        throw error;
      }
    }));
    await this.save();
    return values(all);
  }

  mark(key: string): Mark {
    return { name: `${this.journal.fork}-${key}`.slice(0, 60), tag: this.journal.tag, key };
  }

  status(member: string, machine: string, generation: string | undefined, until: number, stops: readonly AbortSignal[]): Promise<GuestServiceStatus> {
    return this.read("agent status", { member, id: machine }, until, stops, (call) => agents.status(this.cloud, machine, generation, call));
  }

  // ------------------------------------------------------------ the way back

  /**
   * Originals first, then everything the operation owns. It heeds no cancellation.
   * `taken`: all this process knows of the operation is its journal, because another process sent its requests, or this one in an earlier run. The journal is
   * written before each request and says what may have been asked, not what was answered. So whatever it allowed is then a request without a known answer:
   * a pause or a resume while `pauseAsked`, the Arm of every generation not released, the making of everything `asked`.
   */
  async back(taken: boolean): Promise<Back> {
    this.#lenient = true;
    const j = this.journal, actions: string[] = [], errors: string[] = [], doubts: string[] = [];
    const until = performance.now() + this.limits.recovery;
    // Which pauses were answered goes to disk now, beside the first reads. The claims that are used are written once more, before each resume.
    this.save().catch(() => {});
    // When the last requests were sent this process cannot know: for the look that follows they count as sent just now.
    if (taken) this.#gaveUp = performance.now();
    const touched = () => j.pauseAsked || j.generations.some((g) => g.state !== "released");
    let originals: { errors: string[]; doubts: string[] } = { errors: [], doubts: [] };
    if (touched()) originals = await this.#restore(taken, until, actions);
    await this.#clean(Math.max(until, performance.now() + this.limits.request), actions, errors, doubts);
    // A request without an answer usually arrives soon, if it arrives. Looking once more a little later shows most of those at once: a pause that
    // arrived after all, an Arm that shut a gate. It settles nothing: either may as well arrive after that, and stays a doubt unless the look shows it.
    if (originals.doubts.length > 0) {
      await sleep(Math.max(0, this.#gaveUp + this.limits.settle - performance.now()));
      originals = await this.#restore(taken, Math.max(until, performance.now() + this.limits.request), actions);
    }
    errors.unshift(...originals.errors);
    doubts.unshift(...originals.doubts);
    if (doubts.length > 0) j.doubts = [...doubts];
    else delete j.doubts;
    await this.save();
    return { actions, errors, doubts };
  }

  /**
   * One pass over the originals. It resumes those this operation paused, opens their gates, and says what is wrong and what cannot be known. What an
   * original looks like never settles a request without an answer: a pause that is seen on a machine has no name on it.
   */
  async #restore(taken: boolean, until: number, actions: string[]): Promise<{ errors: string[]; doubts: string[] }> {
    const j = this.journal, errors: string[] = [], doubts: string[] = [], members = j.group.members, names = members.map((m) => m.name);
    const seen = await this.#originals(taken, until, actions, errors);
    if (j.pauseAsked) {
      const open = [...this.#unanswered].filter((c) => c.what !== "arm");
      if (taken) doubts.push("a pause or a resume of the originals: the process that asked for them did not record that every one had its answer");
      doubts.push(...new Set(open.map((c) => `the ${c.what} of ${c.member}: no answer`)));
      for (const m of members) {
        const { left } = seen.get(m.name)!;
        if (left !== undefined) doubts.push(leftPaused(m, left));
      }
      // Only who sent every pause and resume itself can know that none is on its way, and only if every one was answered and every original runs after that.
      if (!taken && open.length === 0 && names.every((n) => seen.get(n)!.runs)) Object.assign(j, { pauseAsked: false, paused: [] });
    }
    for (const g of j.generations) {
      if (g.state === "released") continue;
      const unsure = names.filter((n) => seen.get(n)!.gates.get(g.id) === false && (taken || [...this.#unanswered].some((c) => c.what === "arm" && c.member === n && c.generation === g.id)));
      for (const n of unsure) doubts.push(`the Arm of ${n} with generation ${g.id}: ${taken ? "no answer is on record" : "no answer"}, and its agent does not know the generation`);
      if (unsure.length === 0 && names.every((n) => seen.get(n)!.gates.has(g.id))) g.state = "released";
    }
    await this.save();
    return { errors, doubts };
  }

  /**
   * The operator has taken note of these: a request among them may still arrive, and an original among them stays paused; parallax puts neither right
   * after this. Ends everything the operation may still do to the originals.
   */
  acknowledge(doubts: readonly string[]): void {
    const j = this.journal;
    Object.assign(j, { pauseAsked: false, paused: [] });
    for (const g of j.generations) g.state = "released";
    j.acknowledged = { at: new Date().toISOString(), doubts: [...(j.acknowledged?.doubts ?? []), ...doubts] };
    delete j.doubts;
    this.tell("note", "acknowledged", { detail: doubts.join("; ") });
  }

  /** The end of the way back. An end that is not on disk is none: after a few tries the answer is `attention`, whatever was hoped for. */
  async rest(outcome: Outcome): Promise<Outcome> {
    const j = this.journal;
    j.outcome = outcome;
    j.owner = null;
    if (await this.settleOnDisk()) return outcome;
    return (j.outcome = "attention");
  }

  /** The journal as it is now, on disk for certain, or `false` after a few tries. */
  async settleOnDisk(): Promise<boolean> {
    const j = this.journal;
    this.#lenient = false;
    for (let tries = 1, pause = this.limits.poll; ; tries += 1, pause *= 2) {
      try {
        await this.save();
        this.unwritten = undefined;
        return true;
      } catch (error) {
        if (error instanceof Halted) throw error;
        j.evidenceLost = true;
        const why = `the outcome could not be written to the journal: ${text(error)}`;
        if (!j.errors.includes(why)) j.errors.push(why);
        if (tries === TRIES) {
          this.unwritten = why;
          return false;
        }
      }
      await sleep(pause);
    }
  }

  async #originals(taken: boolean, until: number, actions: string[], errors: string[]): Promise<Map<string, Seen>> {
    const j = this.journal, members = j.group.members, paused = j.pauseAsked;
    const seen = new Map<string, Seen>(members.map((m) => [m.name, { runs: false, left: undefined, gates: new Map<string, boolean>() }]));
    let waiting = members.length;
    let allRun!: () => void;
    const running = new Promise<void>((resolve) => (allRun = resolve));
    // One original that cannot be resumed must not keep the gates of the others shut.
    const limit = setTimeout(() => allRun(), Math.min(this.limits.request, this.limits.recovery));
    await Promise.all(members.map(async (member) => {
      const mine = seen.get(member.name)!;
      let counted = false;
      const count = () => {
        if (counted) return;
        counted = true;
        if ((waiting -= 1) === 0) allRun();
      };
      try {
        if (paused) mine.left = await this.#run(member, until, actions);
        mine.runs = mine.left === undefined;
        count();
        await running;
        // A guest that is paused answers nothing and keeps what it holds: its gate is for when it runs again, by a later recovery or by its own watchdog.
        if (mine.runs) for (const g of j.generations) if (g.state !== "released") mine.gates.set(g.id, await this.#open(member, g.id, taken, until, actions));
      } catch (error) {
        if (error instanceof Halted) throw error;
        errors.push(`original ${member.name} (${member.machine}): ${text(error)}`);
      } finally {
        count();
      }
    })).finally(() => clearTimeout(limit));
    return seen;
  }

  /**
   * Until the original runs and is meant to: then it answers nothing. A resume is asked only of an original that this run paused, by the answer to its
   * pause, never of one that only the journal says was paused; or, on the caller's word that nobody else pauses these machines, any, while a pause may have been asked.
   * Any other that is paused, or about to be, is left as it is, and how it was seen is the answer. So is one whose resume had no answer: the claim was
   * given up for it. And so is one whose resume the cluster clearly refused twice: after the first no the original is read again, here, at the top of the
   * loop, and if that read, begun after the no, still shows the pause, the one further resume is asked (`resume`); after that there is no claim.
   * A resume that cannot be recorded first is not sent, and that is an error: at once, and in every later pass, without the caller's word that nobody else pauses
   * these machines; after a few tries with it.
   * A pause that was taken and has not come about yet is waited for: the cluster refuses a resume of a machine that is not paused, and the claim allows one.
   * Only when no more time is left than one request may take is it asked all the same, since nothing else would make the original run.
   */
  async #run(member: Member, until: number, actions: string[]): Promise<string | undefined> {
    const fine = ["running", "paused"];
    let unrecorded = 0;
    for (let pause = this.limits.poll; ; pause = Math.min(pause * 2, 1_000)) {
      let seen = await this.original(member, until, []);
      while (seen.phase === "running" && seen.wanted === "paused" && this.#claims(member) && performance.now() + this.limits.poll + this.limits.request < until) {
        await sleep(this.limits.poll);
        seen = await this.original(member, until, []);
      }
      if (seen.phase === "running" && seen.wanted === "running") return undefined;
      if (!fine.includes(seen.phase) || !fine.includes(seen.wanted)) throw new Error(`it is ${shown(seen)}, which parallax did not ask for`);
      if (seen.wanted === "paused") {
        // What this run does not ask again is an error for as long as the original is seen like this, in every pass: a resume that could not be written down
        // first and so was not sent, and one that the cluster clearly refused twice.
        const unsent = this.#unrecorded.get(member.name), twice = this.#claims(member) ? undefined : this.#twice.get(member.name);
        if (unsent !== undefined) throw unsent;
        if (twice !== undefined) throw new Error(`it is ${shown(seen)} after its resume was clearly refused twice (${twice}): it is not resumed, and this run does not ask again`);
        if (!this.#claims(member)) return shown(seen);
        try {
          await this.resume([member], Math.min(this.limits.request, until - performance.now()), []);
          actions.push(`resumed ${member.name}`);
          pause = this.limits.poll;
        } catch (error) {
          if (error instanceof Halted) throw error;
          const last = error instanceof CloudError && error.code === "not-recorded" && (this.#unrecorded.has(member.name) || (unrecorded += 1) === TRIES);
          if (performance.now() + pause >= until || last) throw error;
        }
      } else if (performance.now() + pause >= until) throw new Error(`it is ${shown(seen)}: its resume was taken, and it does not run yet`);
      await sleep(pause);
    }
  }

  /**
   * Until the original's agent holds no gate for this generation. Answers whether the agent knows the generation: then its Arm has arrived, and can do no more.
   * An agent that knows nothing of it holds no gate of it now, and cannot say whether an Arm is still on its way. `look`: the agent is asked how it stands before
   * anything is asked of it, so that a recovery which is run again and finds the gate open changes nothing.
   */
  async #open(member: Member, generation: string, look: boolean, until: number, actions: string[]): Promise<boolean> {
    const about = { member: member.name, id: member.machine }, ms = () => Math.min(this.limits.request, until - performance.now());
    let last: unknown = new Error("not released in time");
    for (let pause = this.limits.poll; performance.now() < until; pause = Math.min(pause * 2, 1_000)) {
      try {
        let view = look ? await this.ask("agent status", about, ms(), [], (call) => agents.status(this.cloud, member.machine, generation, call)) : undefined;
        if (!view || !agents.harmless(view)) {
          view = await this.ask("release", about, ms(), [], (call) => agents.release(this.cloud, member.machine, generation, call));
          if (agents.harmless(view)) actions.push(`released ${member.name}`);
        }
        if (agents.harmless(view)) return view.generation === generation;
        last = new Error(`the gate is not open: ${agents.describe(view)}`);
        pause = Math.min(pause, this.limits.poll * 2);
      } catch (error) {
        if (error instanceof Halted) throw error;
        last = error;
        if (error instanceof CloudError && error.kind === "missing") {
          const machine = await this.original(member, until, []);
          if (machine.phase === "running") return false;
        }
      }
      await sleep(pause);
    }
    throw last;
  }

  /** Whether a thing has this operation's marks. They alone do not make it ours: marks can be copied. */
  #marked(item: Item, key = item.labels[LABEL_KEY]): boolean {
    return item.tags.includes(this.journal.tag) && item.labels[LABEL_OPERATION] === this.journal.id && item.labels[LABEL_KEY] === key;
  }

  /**
   * Whether a thing is, in all that the cluster says of it, what the request of this key made: of its kind, with the marks, under the name it was given, and
   * where the operation put it: a machine on a network that the operation made, a point of the member's original, the network with the range that was asked
   * for. All of that can be copied, so it never makes a thing ours by itself; but nothing is removed without it, whatever the journal says.
   */
  #exact(item: Item, o: Pick<Owned, "kind" | "key">): boolean {
    const j = this.journal;
    if (item.kind !== o.kind || !this.#marked(item, o.key) || item.name !== this.mark(o.key).name) return false;
    if (o.kind === "machine" && item.nets !== undefined && item.nets.length > 0) {
      const own = j.owned.flatMap((made) => (made.kind === "network" && made.id !== null ? [made.id] : []));
      return own.length === 0 || item.nets.every((network) => own.includes(network));
    }
    if (o.kind === "point" && item.of !== undefined) return j.group.members.some((m) => m.machine === item.of && o.key === `point-${m.name}`);
    if (o.kind === "network" && item.range !== undefined && j.network !== null && j.network.id === item.id) return item.range === j.network.range;
    return true;
  }

  /**
   * Removes what the journal has asked for, and nothing else. A thing is the operation's if its ID was in an answer. What had no answer is looked for by its
   * marks, after `settle`, within which most of what is late appears. Marks can be copied and prove nothing: what is found by them is named and left alone,
   * unless the caller says that such things are the operation's (`Setup.adopt`), and then it has to be the only one. Before anything is stopped or removed its
   * ID is on disk, and right before each such request it must be, by all that the cluster says of it, what that request made (`#exact`). One request makes
   * one thing: if a second thing is there that is as much what a key made as the one on record, nobody can tell from here which of them was, and neither
   * is removed. All ends after a listing that has nothing left of ours or that could be. What
   * had no answer and was not found is a doubt: it was not made so far, and may be made yet. Its entry stays `asked`, and every later recovery looks again.
   */
  async #clean(until: number, actions: string[], errors: string[], doubts: string[]): Promise<void> {
    const j = this.journal, failures = new Map<string, string>();
    const unanswered = (o: Owned) => o.inferred || (o.state === "asked" && o.id === null);
    // Also if all is recorded as gone: whoever recorded that may have died before the listing that confirms it.
    if (j.owned.length === 0) return;
    let unrecorded = 0;
    for (let pause = this.limits.poll; ; pause = Math.min(pause * 2, 1_000)) {
      // Of what had an answer the ID is known, and is asked for itself. `waited` says only that the look by the marks is due, not that nothing can appear after it.
      const waited = !j.owned.some(unanswered) || performance.now() >= this.#gaveUp + this.limits.settle;
      let now: Owned[] = [], listed = false, unsettled = 0, forGood = 0; // refusals that asking again does not change
      let blocked = false; // a machine may be ours and is left alone: it may hold any of the other things
      let held = (o: Owned) => o.state !== "gone"; // may still be there
      const refuse = (id: string, why: string) => {
        failures.set(id, why);
        forGood += 1;
      };
      failures.clear();
      try {
        // What may have lost its tag is only found among everything.
        const all = await this.read("list owned", {}, until, [], (call) => (waited && j.owned.some(unanswered) ? this.cloud.list(call) : this.cloud.list(call, j.tag)));
        const there = all.filter((item) => this.#marked(item));
        const recorded = new Set(j.owned.map((o) => o.id)), unclear = new Set<Owned>();
        // What is protected counts too: it is not removed, but it may be there. Whatever has a mark of ours and is not recorded may be what a request of its kind made, unless it is in every way what another one made.
        const exact = (item: Item, o: Owned) => this.#exact(item, o);
        const open = waited ? j.owned.filter(unanswered) : [];
        const strays = all.filter((item) => (item.tags.includes(j.tag) || item.labels[LABEL_OPERATION] === j.id) && !recorded.has(item.id));
        for (const o of open) {
          const { name } = this.mark(o.key);
          const found = strays.filter((item) => item.kind === o.kind && !open.some((other) => other !== o && exact(item, other)));
          if (o.id === null && found.length === 1 && !exact(found[0]!, o)) {
            unclear.add(o);
            refuse(o.key, `${o.key}: ${found[0]!.id}, named "${found[0]!.name}", has some of its marks and not all, or is not named "${name}"; it may be ours and is not removed`);
          } else if (found.length + (o.id === null ? 0 : 1) > 1) {
            unclear.add(o);
            refuse(o.key, `${o.key}: ${[...(o.id === null ? [] : [o.id]), ...found.map((f) => f.id)].join(" and ")} all have its marks or some of them, and only one can be ours; what is there is not removed`);
          } else if (o.id === null && found[0] && this.#setup.adopt !== true) {
            unclear.add(o);
            refuse(o.key, `${o.key}: ${found[0].id} has its marks, and no answer says that this operation made it; it may be ours and is not removed. ` +
              "If it is, parallax recover --adopt removes it; if not, take its marks away");
          } else if (o.id === null && found[0]) {
            Object.assign(o, { id: found[0].id, state: "made", inferred: true });
            recorded.add(o.id);
          }
        }
        // What an answer named, too: its ID is on record, and the record may be wrong. A twin shows that something is: then the operator has to look.
        for (const o of j.owned) {
          if (o.id === null || o.state !== "made" || unclear.has(o) || !all.some((item) => item.id === o.id)) continue;
          const twins = all.filter((item) => item.id !== o.id && exact(item, o));
          if (twins.length === 0) continue;
          unclear.add(o);
          refuse(o.key, `${o.key}: ${[o.id, ...twins.map((t) => t.id)].join(" and ")} are both what its request would have made, and it made one; what is there is not removed`);
        }
        blocked = [...unclear].some((o) => o.kind === "machine");
        const seen = new Set(there.map((item) => item.id));
        held = (o) => o.state !== "gone" && (o.id !== null || !waited || unclear.has(o));
        now = j.owned.filter((o) => o.id !== null && !unclear.has(o) && (waited || !o.inferred) && (o.state !== "gone" || seen.has(o.id)));
        const loose = now.filter((o) => !this.#recorded.has(o.id!));
        if (loose.length > 0) {
          try {
            await this.save(true);
          } catch (error) {
            if (error instanceof Halted) throw error;
            j.evidenceLost = true;
            unrecorded += 1;
            now = now.filter((o) => !loose.includes(o));
            for (const o of loose) {
              const why = `${o.key} (${o.id}): not removed, because its ID could not be written down first: ${text(error)}`;
              if (unrecorded >= TRIES) refuse(o.id!, why);
              else failures.set(o.id!, why);
            }
          }
        }
        listed = true;
      } catch (error) {
        if (error instanceof Halted) throw error;
        failures.set("list", text(error));
      }
      for (const kind of ORDER) {
        // Points stay as long as a fork that was made of them may be there.
        const these = (kind === "point" && j.owned.some((o) => o.kind === "machine" && held(o))) || (kind !== "machine" && blocked) ? [] : now.filter((o) => o.kind === kind);
        await Promise.all(these.map(async (o) => {
          const id = o.id!;
          if (this.kept.has(id)) return refuse(id, `${o.key} (${id}): it is protected and is not removed`);
          try {
            const ended = await this.#remove(o, id);
            if (ended === "not ours") return refuse(id, `${o.key} (${id}): it does not have the marks of ${j.tag} and its name, or is not where the operation put it, and is not removed`);
            unsettled += 1; // until a listing agrees
            o.state = "gone";
            if (ended === "removed") actions.push(`removed ${o.key}`);
          } catch (error) {
            if (error instanceof Halted) throw error;
            failures.set(id, `${o.key} (${id}): ${text(error)}`);
          }
        }));
        if (these.length > 0) await this.save();
      }
      if (listed && failures.size === forGood && waited && unsettled === 0) break;
      // What the refused ones hold on to cannot go either.
      if (listed && forGood > 0 && waited) until = Math.min(until, performance.now() + this.limits.request);
      if (performance.now() + pause >= until) {
        if (failures.size === forGood) failures.set("time", "no listing came in time that shows nothing of the operation left");
        break;
      }
      await sleep(pause);
    }
    errors.push(...failures.values());
    // Once acknowledged these are known and accepted: recovery goes on looking for them, and no longer asks for attention.
    if (!j.acknowledged) for (const o of j.owned) if (o.state === "asked" && o.id === null && !failures.has(o.key)) doubts.push(`the making of ${o.key}: no answer, and nothing with its marks is there`);
  }

  async #remove({ kind, key }: Owned, id: string): Promise<"removed" | "absent" | "not ours"> {
    const steps: [string, (call: Call) => Promise<void>][] =
      kind === "machine" ? [["stop", (call) => this.cloud.stop(id, call)], ["remove machine", (call) => this.cloud.removeMachine(id, call)]]
        : kind === "disk" ? [["remove disk", (call) => this.cloud.removeDisk(id, call)]]
          : kind === "point" ? [["remove point", (call) => this.cloud.removePoint(id, call)]]
            : [["remove network", (call) => this.cloud.removeNetwork(id, call)]];
    for (const [what, work] of steps) {
      try {
        // The thing itself, by its ID, right before.
        const item = await this.ask("look at", { id }, this.limits.request, [], (call) => this.cloud.item(kind, id, call));
        if (item.id !== id || !this.#exact(item, { kind, key })) return "not ours";
        await this.ask(what, { id }, this.limits.request, [], work);
      } catch (error) {
        if (error instanceof CloudError && error.kind === "missing") return "absent";
        throw error;
      }
    }
    return "removed";
  }

  /** What is recorded and not confirmed gone. */
  left(): { kind: Kind; key: string; id: string | null }[] {
    return this.journal.owned.filter((o) => o.state !== "gone").map(({ kind, key, id }) => ({ kind, key, id }));
  }

  machineOf(member: string): string | null {
    return this.journal.owned.findLast((o) => o.key === `machine-${member}`)?.id ?? null;
  }
}
