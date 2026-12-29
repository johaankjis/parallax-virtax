/**
 * Judges what the coordinator left of one fork. A fork counts only if its own records show the order of the barrier, on every member, and nothing is missing.
 *
 * Each record is read field by field against its shape: one that is missing, of another kind or unknown is a problem. Then the records are held against each
 * other and against what the way forward and the removal ask, request by request: what each agent said at one step against what it said at the others, and
 * when each request began against when what it waits for was answered. What no other record says anything of is only required to be there and to be of its
 * kind: the wall clock (`at`, `startedAt`), the agents' own clocks and their counts of packets where a later report replaced them, and the words of the
 * caller's check after its verdict. tampering.test.ts changes every field in turn, and has that list.
 *
 * What this is for, and what not: it finds a fork that did not go as it should, records that are missing or cut, and records that do not fit each other, as
 * after a change to one of them. Records that somebody wrote anew, all of them and consistently, cannot be told from true ones by this, and neither can what
 * an agent or the cluster said wrongly in the first place.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentStatus, GuestServiceStatus } from "../agent/interface.ts";
import * as agents from "../cli/src/agent.ts";
import { assign, block } from "../cli/src/plan.ts";
import { LIMITS, STATES, type Event, type ForkResult, type Journal, type Kind, type State } from "../cli/src/types.ts";
import { canonical, flag, like, list, map, number, object, one, orNull, record, said, text, time, whole, type Shape } from "./shape.ts";

/** Milliseconds: times in the events are rounded to a tenth; those in the answer to a whole one. */
const ROUNDING = 0.2, WHOLE = 1.2;
type View = { readonly id: string; readonly phase: string; readonly wanted: string };
type Views = Record<string, Record<string, GuestServiceStatus> | undefined> & { readonly machines: Record<string, Record<string, View>>; readonly sequences: unknown };

// ---------------------------------------------------------------- shapes

const KINDS: readonly Kind[] = ["network", "point", "disk", "machine"];
const operationId = like(/^op-[0-9a-f]{16}$/, "an operation"), ip = like(/^\d{1,3}(\.\d{1,3}){3}$/, "an address"), texts = list(text);
const states = one(...STATES), counts = map(whole());
const kept = record({ kind: one(...KINDS), key: said, id: orNull(said) });

const event: Shape = (value, at) => {
  const common = { v: one(1), at: time, ms: number, operation: operationId, state: states, type: one("call", "state", "note"), what: said };
  const type = object(value) ? value["type"] : undefined;
  return type === "call" ? record({ ...common, outcome: one("ok", "refused", "missing", "unknown"), took: number }, { member: said, id: said, detail: text })(value, at)
    : type === "note" ? record(common, { member: said, id: said, detail: text })(value, at) : record(common)(value, at);
};

/** Any answer of the coordinator about a fork, also of one that failed. */
export const forkResult: Shape = record({
  version: one(1), operation: text, group: said, fork: said, outcome: one("complete", "rolled-back", "attention"), reached: states, cancelled: flag, errors: texts,
  rearms: list(record({ generation: said, reason: one("connection-opening"), states: map(counts) })),
  members: list(record({ name: said, original: said, fork: text, old: ip, new: ip, connections: whole() })),
  timings: record({ total: number, gated: orNull(number), paused: orNull(number), pausedByMember: map(number), captured: orNull(number), active: orNull(number), healthy: orNull(number) }),
  left: list(kept),
}, { doubts: texts, report: said });
const outcomes = one("running", "complete", "rolled-back", "removed", "attention");
/** Any answer of the coordinator about a removal or a recovery. */
export const recoverResult: Shape = record({ operation: text, before: outcomes, outcome: outcomes, actions: texts, errors: texts }, { doubts: texts, report: said });

const journalShape: Shape = record({
  version: one(1), id: operationId, tag: said, group: record({ version: one(1), name: said, network: said, members: list(record({ name: said, machine: said })) }), fork: said, startedAt: time,
  owner: orNull(record({ pid: whole(), started: text }, { context: text })), state: states, outcome: outcomes, network: orNull(record({ range: said, id: orNull(said) })),
  members: list(record({ name: said, old: ip, new: ip })), generations: list(record({ id: said, arm: map(said), state: one("arming", "released") })), pauseAsked: flag,
  owned: list(record({ key: said, kind: one(...KINDS), id: orNull(said), state: one("asked", "made", "gone") }, { inferred: one(true) })), errors: texts, result: orNull(forkResult),
}, { paused: texts, retried: texts, doubts: texts, acknowledged: record({ at: time, doubts: texts }), evidenceLost: one(true) });

const port = whole(1, 65535);
const guest: Shape = record({
  version: one(1), configured: flag, configured_machine: orNull(said), restore_hook_seen: flag, generation: orNull(said), worker: one("idle", "running", "exited", "interrupted"), ready: flag,
  status: record({
    version: one(1), generation: said, self: said, phase: one("armed", "released", "expired", "active", "failed"), ready: flag, gate: one("closed", "open", "removed"), address: orNull(ip), sequence: whole(), t: number, error: orNull(text),
    flows: list(record({ peer: said, local_port: port, peer_port: port, inode: whole(), state: one("inherited", "closed"), rx: whole(), tx: whole() })),
    skipped: record({ not_established: counts, outside: whole(), other_local: whole() }),
    counters: record({ rx: whole(), tx: whole(), gated: whole(), collisions: whole(), errors: whole(), fresh: whole(), unplanned: whole(), malformed: whole() }),
  }),
  exit_code: orNull(whole()), signal: orNull(whole()), error: orNull(text),
});
const machineViews = map(record({ id: said, phase: said, wanted: said }));

// ---------------------------------------------------------------- the judge

/**
 * What is wrong with it; empty if nothing is. `state` is the coordinator's state directory, `fork` what it answered, before the removal. `checked`: the caller
 * gave the fork a check, so the records have to show it.
 */
export async function coordinatorProblems(state: string, fork: ForkResult, checked = false): Promise<string[]> {
  const problems: string[] = [], need = (good: boolean, what: string) => void (good || problems.push(what));
  const wrong = forkResult(fork, "the answer");
  if (wrong !== undefined) return [wrong];
  if (operationId(fork.operation, "it") !== undefined) return [`"${fork.operation}" is no operation`];
  const load = async <T>(name: string, shape: Shape, parse: (text: string) => unknown = JSON.parse): Promise<T | undefined> => {
    try {
      const value = parse(await readFile(join(state, name), "utf8")), why = shape(value, name);
      if (why !== undefined) throw new Error(why);
      return value as T;
    } catch (error) {
      problems.push(`missing or unreadable ${name}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };
  const evidence = `evidence/${fork.operation}`, names = fork.members.map((m) => m.name), step = record(Object.fromEntries(names.map((name) => [name, guest])));
  const steps = fork.rearms.flatMap((_, i) => [`armed-${i + 1}`, `released-${fork.operation}-${i + 1}`]), last = fork.rearms.length + 1;
  const [result, views, events, journal] = await Promise.all([
    load<ForkResult>(`${evidence}/result.json`, forkResult),
    load<Views>(`${evidence}/agents.json`, record({
      version: one(1), machines: record({ paused: machineViews, resumed: machineViews }), sequences: record(Object.fromEntries(names.map((name) => [name, list(whole())]))),
      ...Object.fromEntries([...steps, `armed-${last}`, `released-${fork.operation}-${last}`, "resumed", "active"].map((key) => [key, step])),
    })),
    load<readonly Event[]>(`${evidence}/events.jsonl`, list(event), (t) => {
      if (!t.endsWith("\n")) throw new Error("its last line is cut");
      return t.trimEnd().split("\n").map((line): unknown => JSON.parse(line));
    }),
    load<Journal>(`operations/${fork.operation}.json`, journalShape)]);
  if (!result || !views || !events || !journal) return problems;
  try {
    judge({ fork, result, views, events, journal, checked }, need);
  } catch (error) {
    problems.push(`the records cannot be judged: ${error instanceof Error ? error.message : String(error)}`);
  }
  return problems;
}

/** What is asked in each state of a fork that is made, and nothing else is. After that only its removal asks for anything. */
const ASKED: Partial<Record<State, readonly string[]>> = {
  planned: ["read original", "agent status", "read networks", "read machines", "make network"], arming: ["arm", "agent status", "release", "read original"], pausing: ["pause", "read original"],
  capturing: ["make point", "point ready"], resuming: ["resume", "read original", "agent status"], releasing: ["release", "agent status"], copying: ["make disk", "disk ready"],
  creating: ["prepare fork", "make machine", "running", "read fork"], activating: ["agent status"],
};
/** Requests that change something: each is sent once and has a good answer. Any other may have had none, and was then asked again. */
const CHANGES = /^(arm|release|pause|resume|make .*)$/;
/** What a reading of a machine may say (`shown` in operation.ts), as far as an original of a fork that counts can be found: each with where it is being taken. */
const READINGS: Readonly<Record<string, "running" | "paused">> = { running: "running", paused: "paused", "running, wanted paused": "paused", "paused, wanted running": "running" };
/** In which state a thing of each kind is made. */
const MADE: Readonly<Record<Kind, State>> = { network: "planned", point: "capturing", disk: "copying", machine: "creating" };

/** In which order the kinds are removed (`ORDER` in operation.ts). */
const GOING: readonly Kind[] = ["machine", "disk", "point", "network"];

function judge({ fork, result, views, events, journal, checked }: { fork: ForkResult; result: ForkResult; views: Views; events: readonly Event[]; journal: Journal; checked: boolean }, need: (good: boolean, what: string) => void): void {
  const { timings } = fork, count = fork.rearms.length + 1, originals = new Map(journal.group.members.map((m) => [m.name, m.machine])), names = [...originals.keys()].sort();
  const generation = `${fork.operation}-${count}`, same = (a: unknown, b: unknown) => canonical(a) === canonical(b), sorted = (list: Iterable<unknown>) => [...list].map(String).sort();

  // ---- the answer and the journal
  need(same(result, fork), "result.json is not what the coordinator answered");
  need(fork.outcome === "complete" && fork.reached === "complete" && fork.left.length === 0, "the fork did not reach complete");
  need([timings.gated, timings.paused, timings.captured, timings.active, timings.healthy].every((t) => t !== null) && fork.errors.length === 0 && !fork.cancelled && fork.doubts === undefined && fork.report === undefined, "the answer has errors or doubts, or lacks a time");
  need(fork.rearms.length <= LIMITS.rearms, "more re-arms than are allowed");
  need(journal.outcome === "removed" && journal.owned.length > 0 && journal.owned.every((o) => o.state === "gone"), "the journal does not show that everything was removed");
  need(journal.id === fork.operation && journal.tag === `parallax-${fork.operation}` && journal.fork === fork.fork && journal.group.name === fork.group && !journal.pauseAsked && journal.paused?.length === 0 && journal.owner === null && journal.state === "complete" && same(journal.result, fork), "the journal is not of this fork");
  need(journal.errors.length === 0, `the journal has errors: ${journal.errors.join("; ")}`);
  // A resume is asked a second time only after the cluster refused the first, and a fork whose resume was refused is not made.
  need(journal.retried === undefined, `the journal says that a resume was asked a second time: ${journal.retried?.join(", ")}`);
  need(journal.doubts === undefined && journal.acknowledged === undefined, `the journal has something that was not known: ${[...(journal.doubts ?? []), ...(journal.acknowledged?.doubts ?? [])].join("; ")}`);
  need(!journal.evidenceLost, "the coordinator could not write all of its records");
  need(names.length >= 2 && originals.size === journal.group.members.length && same(fork.members.map((m) => [m.name, m.original]), journal.group.members.map((m) => [m.name, m.machine])), "the members are not those of the group");
  let planned: unknown;
  try {
    planned = assign(journal.network!.range, journal.members.map((m) => ({ name: m.name, ip: m.old })));
  } catch { /* no range, or none that is */ }
  need(same(journal.members, fork.members.map((m) => ({ name: m.name, old: m.old, new: m.new }))) && same(journal.members, planned) && new Set(journal.members.map((m) => m.old)).size === names.length, "the addresses are not those that were planned");
  need(same(journal.generations.map((g) => g.id), [...fork.rearms, null].map((_, i) => `${fork.operation}-${i + 1}`)) && journal.generations.every((g) => g.state === "released"), "the generations are not one per arming, all released");
  const watchdogs = new Set<unknown>();
  for (const g of journal.generations) need(same(sorted(Object.keys(g.arm)), names) && names.every((n) => {
    const config = JSON.parse(Buffer.from(g.arm[n]!, "base64").toString("utf8")) as { max_gate_seconds?: number };
    watchdogs.add(config.max_gate_seconds);
    return g.arm[n] === Buffer.from(agents.armBytes(g.id, n, journal.members, config.max_gate_seconds ?? 0)).toString("base64") && whole(1, 300)(config.max_gate_seconds, "it") === undefined;
  }), `what was sent to arm generation ${g.id} is not on record for every member`);
  need(watchdogs.size === 1, "the members were not all armed with the same watchdog, each time");

  // ---- the agents' own words, at each step, from every member
  const said = (key: string, good: (view: GuestServiceStatus, member: ForkResult["members"][number]) => boolean, what: string) =>
    need(fork.members.every((m) => {
      const view = views[key]![m.name]!, status = view.status!;
      // Virtax tells an agent which machine it is in. A fork wakes with what its original was told, and may be told anew.
      const told = view.configured_machine === m.original || (key === "active" && view.configured_machine === m.fork);
      return good(view, m) && told && status.self === m.name && view.configured && view.error === null && status.error === null && view.signal === null && status.counters.errors === 0;
    }), `agents.json does not show every member ${what}`);
  /** An original with its gate shut by this generation. */
  const shut = (v: GuestServiceStatus, own: string, m: ForkResult["members"][number]) => agents.armed(v, own, m.old) && !v.ready && !v.status!.ready && !v.restore_hook_seen && v.exit_code === null;
  const freed = (v: GuestServiceStatus, own: string, m: ForkResult["members"][number]) => agents.released(v, own) && v.status!.generation === own && v.status!.address === m.old && !v.ready && !v.status!.ready && !v.restore_hook_seen;
  said(`armed-${count}`, (v, m) => shut(v, generation, m) && v.status!.flows.length === m.connections, "armed with its gate closed before the pause");
  said("resumed", (v, m) => shut(v, generation, m), "still armed after the capture");
  said(`released-${generation}`, (v, m) => freed(v, generation, m), "of the originals released");
  said("active", (v, m) => agents.active(v, generation, m.new) && v.exit_code === null && v.status!.flows.length === m.connections, "of the fork active with its connections");
  const armed = views[`armed-${count}`]!;
  need("connections" in agents.compare(armed), "the armed members do not agree on the connections");
  // Each arming before the last: complete, given up for an opening connection alone, and undone.
  fork.rearms.forEach((r, i) => {
    const own = `${fork.operation}-${i + 1}`, seen = agents.compare(views[`armed-${i + 1}`]!);
    said(`armed-${i + 1}`, (v, m) => shut(v, own, m), `armed as generation ${i + 1}`);
    said(`released-${own}`, (v, m) => freed(v, own, m), `released from generation ${i + 1}`);
    need(r.generation === own && "opening" in seen && same(seen.opening, r.states), `re-arm ${i + 1} was not for the opening connections it names`);
  });
  // The same connections all along, by their ports, and in the fork none that was closed.
  const tuples = (view: GuestServiceStatus) => view.status!.flows.map((f) => `${f.local_port} ${f.peer} ${f.peer_port}`).sort();
  // An agent finds its connections once, when it is armed, and then reports nothing until it is released or wakes in a fork (agent/src/group.rs). So what it
  // says after the capture is the very report that it gave before the pause. At its release it gives its next one: of the same connections, each with the same
  // socket, and with the same ones left out. And so in the fork, where only a connection that the application had not accepted yet gets its socket's number
  // then; and there three reports were waited for, each later than the one before. Anything else is not what one agent said of one arming.
  const ends = (status: AgentStatus) => status.flows.map((f) => `${f.local_port} ${f.peer} ${f.peer_port} ${f.inode} ${f.state}`).sort();
  for (let i = 1; i <= count; i += 1) for (const n of names) {
    const first = views[`armed-${i}`]![n]!.status!, next = views[`released-${fork.operation}-${i}`]![n]!.status!;
    need(first.flows.every((f) => f.state === "inherited"), `${n} was armed, as generation ${i}, with a connection that it says is closed`);
    need(same(ends(first), ends(next)) && same(first.skipped, next.skipped) && next.sequence === first.sequence + 1, `what ${n} said at its release from generation ${i} is not its next report after its arming, of the same connections`);
  }
  for (const n of names) {
    const first = armed[n]!.status!, now = views["active"]![n]!, counted = (views.sequences as Record<string, readonly number[]>)[n]!;
    need(same(tuples(armed[n]!), tuples(views["resumed"]![n]!)) && same(tuples(armed[n]!), tuples(now)) && now.status!.flows.every((f) => f.state === "inherited"), `the connections of ${n} are not the same before the pause, after it and in the fork`);
    need(same(views["resumed"]![n]!.status, first), `what ${n} said after the capture is not the report that it gave before the pause`);
    need(first.flows.every((f) => now.status!.flows.some((g) => g.local_port === f.local_port && g.peer === f.peer && g.peer_port === f.peer_port && (g.inode === f.inode || f.inode === 0))) && same(first.skipped, now.status!.skipped),
      `the fork of ${n} does not have the sockets of the connections that were armed, or says otherwise what was left out`);
    need(counted.length === 3 && counted.every((s, k) => s > (k === 0 ? first.sequence : counted[k - 1]!)) && counted[2] === now.status!.sequence,
      `agents.json does not show three reports of the fork of ${n}, each later than the one before: the first after its arming, the last the one that is kept`);
  }
  // The machines, as the cluster gave them.
  for (const [step, phase] of [["paused", "paused"], ["resumed", "running"]] as const) {
    need(same(views.machines[step], Object.fromEntries(names.map((n) => [n, { id: originals.get(n), phase, wanted: phase }]))), `agents.json does not show every original ${phase} ${step === "paused" ? "before the captures" : "after its resume"}`);
  }

  // ---- the events: all of this operation, each in the state it is of
  need(events.every((e) => e.operation === fork.operation), "the events are not all of this operation");
  const running = events.reduce<{ state: string; good: boolean }>((so, e) => ({ state: e.type === "state" ? e.what : so.state, good: so.good && e.state === (e.type === "state" ? e.what : so.state) }), { state: "", good: true });
  need(running.good, "an event says that it is of another state than the one it is in");
  const finished = events.findIndex((e) => e.type === "state" && e.what === "complete"), forth = finished < 0 ? [] : events.slice(0, finished + 1), after = events.slice(finished + 1);
  need(finished >= 0, "events.jsonl does not show the operation complete");
  // The times are those of one process. A removal by another counts from its own beginning.
  const inOrder = (all: readonly Event[]) => all.every((e, i) => i === 0 || e.ms >= all[i - 1]!.ms);
  need(inOrder(forth) && inOrder(after), "the events are not in the order of their times");
  const entered = forth.filter((e) => e.type === "state").map((e) => e.what), once = entered.filter((s) => s !== "arming");
  need(same(once, STATES.filter((s) => s !== "arming" && (s !== "checking" || once.includes(s)))) && entered.filter((s) => s === "arming").length === count, "the states were not passed in their order");
  const began = (e: Event) => e.ms - e.took!, called = (all: readonly Event[]) => all.filter((e) => e.type === "call"), calls = (what: string) => called(forth).filter((e) => e.what === what), good = (what: string) => calls(what).filter((e) => e.outcome === "ok");
  /** When this state was entered, the last time. */
  const at = (state: State) => forth.findLast((e) => e.type === "state" && e.what === state)?.ms ?? NaN;
  let since = 0;
  for (const e of forth) {
    if (e.type === "state") since = e.ms;
    if (e.type !== "call") continue;
    need(ASKED[e.state]?.includes(e.what) === true, `"${e.what}" was asked in ${e.state}, where nothing asks for it`);
    need(began(e) >= since - ROUNDING, `out of order: "${e.what}" was asked before ${e.state} was entered`);
    // A range that another took meanwhile is the only clear no that a fork survives, and it is asked for another.
    const taken = e.what === "make network" && e.outcome === "refused" && /^(range|address)-taken: /.test(e.detail ?? "");
    need(e.outcome === "ok" || taken || (!CHANGES.test(e.what) && e.outcome === "unknown"), `"${e.what}" ${e.member ?? ""} ended with ${e.outcome}`);
    need(e.outcome !== "ok" ? e.detail !== undefined : (e.detail !== undefined) === ["read original", "read fork", "point ready"].includes(e.what), `"${e.what}" ${e.member ?? ""} says ${e.detail === undefined ? "nothing" : "something that it cannot"}`);
  }

  // ---- what was made: each once, by one request with a good answer, and nothing found by its marks alone
  const id = (key: string) => journal.owned.find((o) => o.key === key)?.id, forked = (n: string) => id(`machine-${n}`), owned = journal.owned.filter((o) => o.id !== null);
  /** Of which member a thing is, by its key; "" for the network; undefined if no fork of this group has such a key. */
  const whose = (o: { readonly key: string; readonly kind: Kind }) => (o.kind === "network" ? (/^network(-[1-9]\d*)?$/.test(o.key) ? "" : undefined)
    : names.filter((n) => (o.kind === "disk" ? o.key.startsWith(`disk-${n}-`) : o.key === `${o.kind}-${n}`)).sort((a, b) => b.length - a.length)[0]);
  const per = (kind: Kind, n: string) => owned.filter((o) => o.kind === kind && whose(o) === n).length;
  need(new Set(journal.owned.map((o) => o.key)).size === journal.owned.length && new Set(owned.map((o) => o.id)).size === owned.length && journal.owned.every((o) => !o.inferred && whose(o) !== undefined && (o.id !== null || o.kind === "network")) &&
    per("network", "") === 1 && names.every((n) => per("point", n) === 1 && per("machine", n) === 1 && per("disk", n) >= 1) && !owned.some((o) => [...originals.values(), journal.group.network].includes(o.id!)), "the journal does not have what a fork of this group makes");
  const notes = forth.filter((e) => e.type === "note" && e.what === "made");
  need(same(sorted(notes.map((e) => `${e.detail} ${e.id} ${e.member ?? ""} ${e.state}`)), sorted(owned.map((o) => `${o.key} ${o.id} ${whose(o)} ${MADE[o.kind]}`))), "what the journal has is not what events.jsonl shows to have been made");
  for (const kind of KINDS) for (const n of kind === "network" ? [""] : names) {
    need(good(`make ${kind}`).filter((e) => (e.member ?? "") === n && e.id === undefined).length === per(kind, n), `events.jsonl does not show the making of each ${kind}${n && ` of ${n}`} with its answer`);
  }
  need(calls("make network").length === journal.owned.filter((o) => o.kind === "network").length, "events.jsonl does not show each network that was asked for");
  need(journal.network !== null && per("network", "") === 1 && owned.find((o) => o.kind === "network")!.id === journal.network.id && block(journal.network.range).last - block(journal.network.range).first === 255, "the network is not the one that was made");
  need(fork.members.every((m) => m.fork !== "" && m.fork === forked(m.name)), "the fork's machines are not those of the journal");

  // ---- of whom each request was
  const of: Readonly<Record<string, (e: Event) => boolean>> = {
    "read networks": () => true, "read machines": () => true, "make network": () => true, "make point": () => true, "make disk": () => true, "make machine": () => true, "prepare fork": () => true,
    "point ready": (e) => e.id === id(`point-${e.member}`), "disk ready": (e) => owned.some((o) => o.kind === "disk" && o.id === e.id && whose(o) === e.member), running: (e) => e.id === forked(e.member!), "read fork": (e) => e.id === forked(e.member!),
  };
  for (const e of called(forth)) {
    const alone = ["read networks", "read machines", "make network"].includes(e.what), bare = alone || /^(make .*|prepare fork)$/.test(e.what);
    const right = of[e.what] ?? ((one: Event) => one.id === (one.state === "activating" ? forked(one.member!) : originals.get(one.member!)));
    need((e.member === undefined) === alone && (alone || originals.has(e.member!)) && (e.id === undefined) === bare && right(e), /^(arm|release)$/.test(e.what) ? "arming and releasing were not asked of the originals alone"
      : e.what === "point ready" ? "the points that were ready are not those of the journal" : e.what === "read original" ? "a reading of an original is of another machine" : `"${e.what}" was asked of ${e.member ?? "nobody"} (${e.id ?? "-"}), which is not whom it is for`);
  }

  // ---- the order of the requests, from when each began and ended
  need(!forth.some((e) => e.type === "note" && !["made", "re-arm", "check"].includes(e.what)), "events.jsonl shows a failure or a recovery before the fork was complete");
  // The caller's check, if it gave one: once, and that it passed. What it says after that is its own.
  need(forth.filter((e) => e.type === "note" && e.what === "check").length === (once.includes("checking") ? 1 : 0) && forth.every((e) => e.type !== "note" || e.what !== "check" || (e.state === "checking" && e.detail?.startsWith("passed: ") === true)) &&
    (!checked || once.includes("checking")), "events.jsonl does not show the check of the fork, or not that it passed");
  need(same(forth.filter((e) => e.type === "note" && e.what === "re-arm").map((e) => [e.state, JSON.parse(e.detail ?? "null")]), fork.rearms.map((r) => ["arming", r.states])), "the re-arms in events.jsonl are not those of the result");
  const pausing = forth.findIndex((e) => e.type === "state" && e.what === "pausing");
  /** One good answer for each original, and no other request of the kind. Answers when the first began and the last ended. */
  const barrier = (what: string, from: readonly Event[]): { began: number; ended: number } => {
    const right = from.length === names.length && from.every((e) => e.outcome === "ok") && same(sorted(from.map((e) => e.member)), names) && from.every((e) => began(e) >= -ROUNDING);
    need(right, `events.jsonl does not show one ${what} for each original`);
    return right ? { began: Math.min(...from.map(began)), ended: Math.max(...from.map((e) => e.ms)) } : { began: NaN, ended: NaN };
  };
  const arm = barrier("arm", calls("arm").slice(-names.length)), pause = barrier("pause", calls("pause")), capture = barrier("capture", calls("make point"));
  const ready = barrier("point ready", good("point ready")), resume = barrier("resume", calls("resume"));
  const release = barrier("release", calls("release").filter((e) => forth.indexOf(e) > pausing));
  need(calls("arm").length === names.length * count && calls("release").length === names.length * count, "events.jsonl does not show one arm and one release per generation and original");
  const order = (first: { ended: number }, then: { began: number }, what: string) => need(first.ended <= then.began + ROUNDING, `out of order: ${what}`);
  // A point that was ready says so, and of which machine it is.
  need(good("point ready").every((e) => e.detail === `ready, of ${originals.get(e.member!)}`), "a point was not ready, or is of another machine");
  need(calls("point ready").every((e) => began(e) >= capture.ended - ROUNDING), "out of order: a point was looked at before every capture was answered");
  // Every reading of an original, not only that there was one: what it said has to fit what had been asked of it by then. Before its pause it runs; from the
  // answers to the pauses on it is being paused, and is paused before the captures; from the answers to the resumes on it is made to run, and runs before the
  // releases. A reading that contradicts that, or that nobody can read, shows a barrier that did not hold, or records that are not those of this fork.
  const readings = good("read original");
  need(readings.every((e) => Object.hasOwn(READINGS, e.detail ?? "")), "a reading of an original does not say how it was");
  for (const n of names) {
    const own = readings.filter((e) => e.member === n), told = (from: Event[]) => from.map((e) => `"${e.detail}"`).join(", ") || "nothing";
    const before = own.filter((e) => began(e) < pause.began - ROUNDING), held = own.filter((e) => began(e) >= pause.ended - ROUNDING && began(e) < resume.began - ROUNDING), then = own.filter((e) => began(e) >= resume.ended - ROUNDING);
    need(before.length + held.length + then.length === own.length, `${n} was read while the pauses or the resumes were being asked`);
    need(before.length > 0 && before.every((e) => e.detail === "running" && e.ms <= pause.began + ROUNDING), `${n} was not read as running each time before its pause: ${told(before)}`);
    need(held.every((e) => READINGS[e.detail!] === "paused") && held.at(-1)?.detail === "paused" && held.at(-1)!.ms <= capture.began + ROUNDING && !held.some((e, i) => i > 0 && held[i - 1]!.detail === "paused" && e.detail !== "paused"),
      `${n} was not read as paused, and staying so, before the captures: ${told(held)}`);
    const back = then.findLast((e) => e.ms <= release.began + ROUNDING);
    need(then.every((e) => READINGS[e.detail!] === "running") && back?.detail === "running" && !then.some((e, i) => i > 0 && then[i - 1]!.detail === "running" && e.detail !== "running"),
      `${n} was not read as running, and staying so, before the releases: ${told(then)}`);
  }
  need(good("read fork").every((e) => e.detail === "running"), "a machine of the fork was not read as running");
  /** That each of these was read, with an answer, between two moments. */
  const read = (what: string, of: (name: string) => string | null | undefined, from: number, to: number, times: number, when: string) => need(names.every((n) =>
    good(what).filter((e) => e.member === n && e.id === of(n) && began(e) >= from - ROUNDING && e.ms <= to + ROUNDING).length >= times), `events.jsonl does not show ${what} of every member ${when}`);
  const original = (n: string) => originals.get(n);
  read("read original", original, 0, at("network-ready"), 1, "before anything was made");
  read("agent status", original, 0, at("network-ready"), 1, "before anything was made");
  read("read original", original, pause.ended, capture.began, 1, "between the pauses and the captures");
  read("read original", original, resume.ended, release.began, 1, "between the resumes and the releases");
  read("agent status", original, resume.ended, release.began, 1, "between the resumes and the releases");
  read("running", forked, at("creating"), at("activating"), 1, "in the fork");
  read("read fork", forked, at("creating"), at("activating"), 1, "in the fork");
  read("prepare fork", () => undefined, at("creating"), at("activating"), 1, "for the fork");
  read("agent status", forked, at("activating"), at("complete"), 3, "in the fork, three times");
  need(good("read networks").length > 0 && good("read machines").length > 0, "events.jsonl does not show that the addresses in use were read");
  need(owned.filter((o) => o.kind === "disk").every((o) => good("disk ready").some((e) => e.id === o.id)), "events.jsonl does not show every disk ready");
  // And the requests of each arming before the last, in its own part of the events.
  const starts = forth.flatMap((e, i) => (e.type === "state" && e.what === "arming" ? [i] : []));
  fork.rearms.forEach((_, i) => {
    const part = called(forth.slice(starts[i], starts[i + 1])), own = (what: string) => part.filter((e) => e.what === what), when = `of generation ${i + 1}`;
    const shutBy = barrier(`arm ${when}`, own("arm")), freedBy = barrier(`release ${when}`, own("release"));
    order(shutBy, freedBy, `a release before the end of arming, ${when}`);
    need(names.every((n) => {
      const since = own("read original").filter((e) => e.outcome === "ok" && e.member === n);
      return since.length > 0 && since.every((e) => began(e) >= freedBy.ended - ROUNDING && e.detail === "running");
    }), `the originals were not read as running after the release ${when}`);
  });
  order(arm, pause, "a pause was asked before every member had been armed");
  order(pause, capture, "a capture was asked before every original was paused");
  order(ready, resume, "an original was resumed before every point was ready");
  order(resume, release, "an original was released before all had been resumed");

  // ---- nothing was asked before what it waits for was answered. A request began `took` before its event, and what it waits for ended at the time of its own.
  /** What is asked in this state batch after batch: nothing of a batch before every good answer of the one before it. */
  const batches = (state: State, ...stages: readonly (readonly string[])[]) => {
    let done = -Infinity;
    for (const stage of stages) {
      const these = called(forth).filter((e) => e.state === state && stage.includes(e.what));
      need(these.every((e) => began(e) >= done - ROUNDING), `out of order: "${stage.join('" or "')}" was asked in ${state} before what it waits for was answered`);
      done = Math.max(done, ...these.filter((e) => e.outcome === "ok").map((e) => e.ms));
    }
  };
  batches("planned", ["read original"], ["agent status"], ["read networks", "read machines"], ["make network"]);
  batches("resuming", ["resume"], ["read original"], ["agent status"]);
  batches("copying", ["make disk"], ["disk ready"]);
  batches("creating", ["prepare fork"], ["make machine"], ["running", "read fork"]);
  /** One after the other: each began after the one before it had ended. */
  const inTurn = (all: readonly Event[]) => all.every((e, i) => i === 0 || began(e) >= all[i - 1]!.ms - ROUNDING);
  need(inTurn(calls("make network")), "out of order: a network was asked for before the answer about the range before it");
  // Of one member one thing is asked at a time, from its first reading to the last report of its fork. Only its disks are made, and awaited, side by side.
  for (const n of names) need(inTurn(called(forth).filter((e) => e.member === n && e.what !== "make disk" && e.what !== "disk ready")), `out of order: something was asked of ${n} before what had been asked of it before was answered`);
  for (const o of owned.filter((o) => o.kind === "disk")) need(inTurn(calls("disk ready").filter((e) => e.id === o.id)), `out of order: ${o.key} was looked at before the look before it was answered`);
  // And nothing of a thing before the answer that named it.
  const madeAt = new Map(notes.map((e) => [e.id, e.ms]));
  need(called(forth).every((e) => e.id === undefined || !madeAt.has(e.id) || began(e) >= madeAt.get(e.id)! - ROUNDING), "out of order: something was asked of a thing before the answer that made it");

  // ---- the times that are published are those of the events
  const between = (what: string, ms: number | null, least: number, most: number) => need(ms !== null && ms >= least - WHOLE && ms <= most + WHOLE, `the answer says ${what} ${ms} ms, and the events ${Math.round(least)} to ${Math.round(most)}`);
  const runs = (n: string) => readings.filter((e) => e.member === n && began(e) >= resume.ended - ROUNDING && e.detail === "running")[0]?.ms ?? NaN;
  between("gated", timings.gated, release.ended - arm.began, at("released") - at("arming"));
  between("paused", timings.paused, Math.max(...names.map(runs)) - pause.began, release.began - at("pausing"));
  need(same(sorted(Object.keys(timings.pausedByMember)), names), "the answer does not say how long each original was paused");
  for (const n of names) between(`${n} was paused`, timings.pausedByMember[n] ?? null, runs(n) - began(calls("pause").find((e) => e.member === n)!), release.began - at("pausing"));
  between("captured", timings.captured, ready.ended - capture.began, at("captured") - at("capturing"));
  const next = forth.findIndex((e) => e.type === "state" && e.what === "activating"), then = forth.findIndex((e, i) => i > next && e.type === "state");
  between("active", timings.active, forth[then - 1]?.ms ?? NaN, forth[then]?.ms ?? NaN);
  between("healthy", timings.healthy, forth.at(-2)?.ms ?? NaN, at("complete"));
  between("in all", timings.total, Math.max(timings.healthy ?? NaN, at("complete")), at("complete"));

  // ---- the removal: everything that was made, itself, and nothing else
  need(same(after.filter((e) => e.type !== "call").map((e) => `${e.type} ${e.what}`), ["note recovery", "note recovered"]) && after[0]?.what === "recovery" && after[0].detail === "from complete, complete" && after.at(-1)?.what === "recovered" && after.at(-1)!.detail?.startsWith("removed") === true, "events.jsonl does not show the removal, and it alone, after the fork was complete");
  const removal = called(after);
  need(!removal.some((e) => /^(arm|release|pause|resume|make .*)$/.test(e.what) || [...originals.values()].includes(e.id ?? "")), "events.jsonl shows an original touched again after the fork was complete");
  // A clear no to a stop or a removal changed nothing: something may still have held the thing. The coordinator looks and asks again, and the no stays in the events.
  const refused = (e: Event) => e.outcome === "refused" && (e.what === "stop" || e.what.startsWith("remove ")) && /^[\w-]+: /.test(e.detail ?? "");
  need(removal.every((e) => began(e) >= -ROUNDING && e.member === undefined && (e.what === "list owned" ? e.id === undefined && ["ok", "unknown"].includes(e.outcome!) :
    owned.some((o) => o.id === e.id && ["look at", `remove ${o.kind}`, ...(o.kind === "machine" ? ["stop"] : [])].includes(e.what)) && (e.outcome === "ok" || refused(e) || (["missing", "unknown"].includes(e.outcome!) && e.detail !== undefined)))), "events.jsonl shows something in the removal that is none of it");
  for (const o of owned) {
    const own = removal.filter((e) => e.id === o.id), done = own.findIndex((e) => e.outcome === "missing" || (e.outcome === "ok" && e.what === `remove ${o.kind}`));
    // Looked at right before each step, and answered before the step began: that it is there, and has its marks. Whatever had no answer was asked again.
    const right = done >= 0 && inTurn(own) && own.slice(0, done + 1).every((e, i) => e.what === "look at" || (own[i - 1]?.what === "look at" && own[i - 1]!.outcome === "ok")) &&
      own.slice(done + 1).every((e) => e.what === "look at" || e.outcome === "missing") && (own[done]!.outcome === "missing" || o.kind !== "machine" || own.slice(0, done).some((e) => e.what === "stop" && e.outcome === "ok"));
    need(right, `events.jsonl does not show ${o.key} (${o.id}) removed`);
    // What was refused counts only if the thing then went by a request of this removal: one with a good answer, or one after the last refusal without any, after which it was missing.
    const last = own.findLastIndex(refused);
    need(last < 0 || (own.every((e, i) => !refused(e) || (own[i - 1]?.what === "look at" && own[i - 1]!.outcome === "ok")) && own.some((e, i) => e.what === `remove ${o.kind}` && (e.outcome === "ok" || (e.outcome === "unknown" && i > last)))),
      `events.jsonl shows that the removal of ${o.key} (${o.id}) was refused, and not that it went by a later request`);
  }
  const gone = owned.filter((o) => removal.some((e) => e.id === o.id && e.what === `remove ${o.kind}` && e.outcome === "ok")).map((o) => `removed ${o.key}`);
  need(same(sorted((after.at(-1)?.detail ?? "").replace(/^removed: /, "").split("; ").filter((line) => line !== "")), sorted(gone)), "what the removal says that it removed is not what it asked for");
  need(removal[0]?.what === "list owned" && removal.at(-1)?.what === "list owned" && removal.at(-1)!.outcome === "ok", "events.jsonl does not show the listings around the removal");
  // Each pass of the removal begins with a listing, after all that was asked before it, and asks nothing before that listing is answered. In a pass the machines
  // go first, then the disks, the points and the network: each kind after the answers about the one before.
  const listings = removal.flatMap((e, i) => (e.what === "list owned" ? [i] : []));
  need(removal.every((e, i) => {
    if (e.what === "list owned") return i === 0 || began(e) >= removal[i - 1]!.ms - ROUNDING;
    const listing = removal[listings.findLast((at) => at < i) ?? -1];
    return listing?.outcome === "ok" && began(e) >= listing.ms - ROUNDING;
  }), "out of order: the removal did not ask each thing after a listing, and list again after all that it had asked");
  listings.forEach((from, k) => {
    const pass = removal.slice(from + 1, listings[k + 1]);
    let done = -Infinity;
    for (const kind of GOING) {
      const these = pass.filter((e) => owned.some((o) => o.id === e.id && o.kind === kind));
      need(these.every((e) => began(e) >= done - ROUNDING), `out of order: the removal asked something of a ${kind} before the answers about what goes before it`);
      done = Math.max(done, ...these.map((e) => e.ms));
    }
  });
}

/** What is on record of an attempt that gave no result. `unknown`: why its re-arms could not be counted; the number in `result` is then no count. */
export interface Remains { readonly result: ForkResult; readonly unknown?: string }

/**
 * What the coordinator's records say of an attempt that gave no result: how far it came and its re-arms, which are published even so. It is a failed attempt
 * whatever they say. `operation`: the ID that the coordinator told this attempt before it asked for anything, never one found by the fork's name, which may
 * be used again. Undefined: it was told none, so nothing was asked and nothing armed. What cannot be read is said to be unknown, not counted as none.
 */
export async function remains(state: string, operation: string | undefined, group: string, fork: string, without: ForkResult): Promise<Remains> {
  if (operation === undefined) return { result: without };
  const known = { ...without, operation };
  if (!/^op-[0-9a-f]{16}$/.test(operation)) return { result: known, unknown: `"${operation}" is no operation` };
  let journal: Journal;
  try {
    journal = JSON.parse(await readFile(join(state, "operations", `${operation}.json`), "utf8")) as Journal;
    if (journal.version !== 1 || journal.id !== operation || journal.group.name !== group || journal.fork !== fork || !Array.isArray(journal.generations)) throw new Error("it is not that of this attempt");
    if (journal.generations.some((g, i) => g.id !== `${operation}-${i + 1}`)) throw new Error("its generations are not in order");
  } catch (error) {
    return { result: known, unknown: `the journal of ${operation}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const count = Math.max(0, journal.generations.length - 1); // each further generation was a re-arm; the note alone is only the intent
  const { result } = journal;
  if (result) {
    if (result.operation === operation && result.fork === fork && Array.isArray(result.rearms) && result.rearms.length === count) return { result };
    return { result: known, unknown: `the journal of ${operation}: its result does not fit its ${journal.generations.length} generations` };
  }
  const lines = (await readFile(join(state, "evidence", operation, "events.jsonl"), "utf8").catch(() => "")).split("\n");
  const states = lines.flatMap((line) => {
    try {
      const event = JSON.parse(line) as Event;
      return event.operation === operation && event.type === "note" && event.what === "re-arm" ? [JSON.parse(event.detail!) as ForkResult["rearms"][number]["states"]] : [];
    } catch {
      return []; // the line that was cut
    }
  });
  return { result: {
    ...known, reached: journal.state,
    rearms: Array.from({ length: count }, (_, i) => ({ generation: `${operation}-${i + 1}`, reason: "connection-opening", states: states[i] ?? {} })),
  } };
}
