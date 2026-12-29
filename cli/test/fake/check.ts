// Invariants 1 to 13 of docs/coordinator-contract.md, from the cluster's state, its call log and the journal files.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { GuestServiceStatus } from "../../../agent/interface.ts";
import type { Journal, MachineView, NewFork, PointView } from "../../src/types.ts";
import { MUTATING } from "./cluster.ts";
import type { Request } from "./cluster.ts";
import { snapshot } from "./world.ts";
import type { World } from "./world.ts";

export interface Violation { readonly check: string; readonly detail: string }

export function journals(state: string): Journal[] {
  let names: string[];
  try { names = readdirSync(join(state, "operations")); } catch { return []; }
  return names.filter((n) => n.endsWith(".json")).map((n) => JSON.parse(readFileSync(join(state, "operations", n), "utf8")) as Journal);
}

const recovering = (state: string, id: string): boolean => {
  try { return readFileSync(join(state, "evidence", id, "events.jsonl"), "utf8").includes('"what":"recovery"'); } catch { return false; }
};

/** Invariant 10, judged as each request starts, from what is on disk then. */
export function watchJournal(w: World, state: () => string, violations: Violation[]): void {
  w.cluster.onStart.push((r) => {
    const fail = (detail: string) => violations.push({ check: "inv10-journal", detail: `${r.method} ${r.member}: ${detail}` });
    const args = r.args as { key?: string; tag?: string; mark?: { key: string; tag: string }; generation?: string } | undefined;
    const mark = r.method === "createFork" ? args?.mark : args;
    if (r.method === "createNetwork" || r.method === "capture" || r.method === "copyDisk" || r.method === "createFork") {
      const journal = journals(state()).find((j) => j.tag === mark?.tag);
      const named = journal?.owned.filter((o) => o.key === mark?.key) ?? [], owned = named[0];
      if (named.length > 1) fail(`${mark?.key} is named ${named.length} times in the journal`);
      else if (!owned) fail(`${mark?.key} is not named in the journal`);
      else if (owned.state !== "asked") fail(`${mark?.key} is ${owned.state} before the request`);
    } else if (r.method === "pause") {
      if (!journals(state()).some((j) => j.pauseAsked && j.members.length > 0)) fail("pauseAsked was not written");
    } else if (r.method === "agent.Arm") {
      const sent = JSON.stringify(args);
      const kept = journals(state()).flatMap((j) => j.generations).filter((g) => g.id === args?.generation)
        .flatMap((g) => Object.values(g.arm)).map((b) => JSON.stringify(JSON.parse(Buffer.from(b, "base64").toString())));
      if (!kept.includes(sent)) fail("the Arm request is not in the journal");
    } else if (r.method === "resume") {
      // Whatever becomes of this request, or of the process: the pause is not claimed a second time.
      const open = journals(state()).filter((j) => j.outcome !== "removed" && j.outcome !== "rolled-back" && j.group.members.some((m) => m.machine === r.target));
      if (open.some((j) => j.paused?.includes(r.member))) violations.push({ check: "inv12-claim-kept", detail: `${r.member} was asked to resume while the journal still claimed its pause` });
      // The one further resume after a clear no is named on disk before it is sent; and nothing is named there that is not asked.
      const before = w.cluster.log.filter((one) => one.method === "resume" && one.target === r.target && one !== r && !one.exclusive && one.start > (w.cluster.log.findLast((p) => p.method === "pause" && p.target === r.target)?.start ?? 0));
      const named = open.some((j) => j.retried?.includes(r.member));
      if (!r.exclusive && before.length > 0 && !named) violations.push({ check: "inv12-retry-unrecorded", detail: `${r.member} was asked to resume once more, and the journal on disk did not say so` });
      if (!r.exclusive && before.length === 0 && named) violations.push({ check: "inv12-retry-unrecorded", detail: `${r.member} is asked to resume for the first time, and the journal on disk says that it is the second` });
      // Nor does another run than the one that paused it: a recovery has only the journal, which cannot say how the claim ended.
      if (!r.exclusive && open.some((j) => recovering(state(), j.id))) violations.push({ check: "inv12-other-run", detail: `${r.member} was asked to resume by a recovery, without the caller's word` });
    } else if (REMOVING.has(r.method) && r.tags.some((t) => t.startsWith("parallax-op-"))) {
      if (!journals(state()).some((j) => j.owned.some((o) => o.id === r.target))) violations.push({ check: "inv13-id-unrecorded", detail: `${r.method} ${r.target}, whose ID is in no journal` });
    }
  });
}

const MAKES = new Set(["createNetwork", "capture", "copyDisk", "createFork"]);
const REMOVING = new Set(["stop", "removeMachine", "removeDisk", "removePoint", "removeNetwork"]);

export interface Expect {
  /** Outcome each journal may have. By default anything at rest but attention. */
  attention?: boolean;
  /** A late Arm may land after everything was settled: only the guest's watchdog ends it. */
  gateLeftToWatchdog?: boolean;
}

const status = (r: Request) => {
  if (!r.ok || !(r.answer instanceof Uint8Array)) return undefined;
  return JSON.parse(new TextDecoder().decode(r.answer)) as GuestServiceStatus;
};
const releasedReply = (s: GuestServiceStatus) => s.status?.phase === "released" && s.status.gate === "removed" && s.worker === "exited" && s.exit_code === 0;
const sent = (r: Request) => (r.args as { generation: string }).generation;

/** Everything the log alone can show about one fork. */
function ordering(w: World, journal: Journal, log: readonly Request[], add: (check: string, detail: string) => void): void {
  const originals = [...w.cluster.originals.entries()].filter(([id]) => journal.group.members.some((m) => m.machine === id));
  const generations = new Set(journal.generations.map((g) => g.id));
  const points = new Set<string>();
  for (const r of log) if (r.method === "capture" && (r.args as { tag: string }).tag === journal.tag) points.add(r.target);
  const mine = log.filter((r) => {
    const a = r.args as { tag?: string; generation?: string; mark?: { tag: string } } | undefined;
    return a?.tag === journal.tag || a?.mark?.tag === journal.tag || (a?.generation !== undefined && generations.has(a.generation));
  });
  if (mine.length === 0) return;
  const from = mine[0]!.start;
  // The fork's own requests: from its first to the next operation's first.
  const next = log.find((r) => r.method === "createNetwork" && r.start > from && (r.args as { tag: string }).tag !== journal.tag);
  const own = log.filter((r) => r.start >= from && (!next || r.start < next.start));

  const firstPause = own.find((r) => r.method === "pause");
  if (firstPause) {
    const arms = own.filter((r) => r.method === "agent.Arm" && r.start < firstPause.start);
    const generation = arms.length ? sent(arms.at(-1)!) : undefined;
    const reports = new Map<string, GuestServiceStatus>();
    for (const [id, name] of originals) {
      const last = own.findLast((r) => r.target === id && (r.method === "agent.Arm" || r.method === "agent.Status") && r.end !== null && r.end < firstPause.start && r.ok);
      const s = last && status(last);
      if (!s || s.generation !== generation || s.status?.phase !== "armed" || s.status.gate !== "closed" || s.worker !== "running") {
        add("inv4-pause-early", `${name} had not reported armed with a closed gate`);
      } else reports.set(name, s);
    }
    for (const [name, s] of reports) {
      if (Object.keys(s.status!.skipped.not_established).some((k) => (k === "SYN_SENT" || k === "SYN_RECV") && s.status!.skipped.not_established[k]! > 0)) {
        add("inv4-pause-early", `${name} had a connection opening`);
      }
      for (const f of s.status!.flows) {
        const mirrored = reports.get(f.peer)?.status!.flows.some((g) => g.peer === name && g.local_port === f.peer_port && g.peer_port === f.local_port);
        if (reports.has(f.peer) && !mirrored) add("inv4-pause-early", `${name}'s connection with ${f.peer} is listed by one end only`);
      }
    }
  }

  const firstCapture = own.find((r) => r.method === "capture");
  if (firstCapture) {
    for (const [id, name] of originals) {
      // The answer to a pause says that it was taken, not that the machine is paused: that has to have been read.
      const seen = own.some((r) => r.ok && r.end! < firstCapture.start && (
        (r.method === "machine" && r.target === id && (r.answer as { phase: string }).phase === "paused")
        || (r.method === "machines" && (r.answer as { id: string; phase: string }[]).some((m) => m.id === id && m.phase === "paused"))));
      if (!seen) add("inv5-capture-early", `${name} had not been read as paused`);
      else if (firstCapture.originals[name] !== "paused") add("inv5-capture-early", `${name} was ${firstCapture.originals[name]}`);
    }
  }

  const resumes = own.filter((r) => r.method === "resume");
  if (journal.result?.outcome === "complete" && resumes[0]) {
    const ready = new Set(own.filter((r) => (r.method === "pointReady" || r.method === "capture") && r.ok && r.end! < resumes[0]!.start && (r.answer as { ready: boolean }).ready)
      .map((r) => (r.answer as { of: string }).of));
    for (const [id, name] of originals) if (!ready.has(id)) add("inv6-resume-early", `${name}'s point was not ready at the first resume`);
  }

  const firstFork = own.find((r) => r.method === "createFork");
  if (firstFork) {
    for (const [id, name] of originals) {
      const resumed = own.find((r) => r.method === "resume" && r.target === id && r.start < firstFork.start);
      const armed = resumed && own.find((r) => r.method.startsWith("agent.") && r.target === id && r.start > resumed.start && r.end! < firstFork.start
        && status(r)?.status?.phase === "armed" && status(r)?.generation === [...generations].at(-1));
      const released = armed && own.some((r) => r.method.startsWith("agent.") && r.target === id && r.start > armed.start && r.end! < firstFork.start
        && status(r) !== undefined && releasedReply(status(r)!));
      if (!armed || !released) add("inv8-fork-without-armed", `${name} was not seen armed after its resume and then released`);
    }
  }

  for (const r of own.filter((x) => x.method === "createFork")) {
    const fork = r.args as NewFork;
    const planned = journal.members.find((m) => m.name === r.member);
    for (const net of fork.nets) {
      const network = w.cluster.nets.get(net.network);
      if (network && !network.tags.includes(journal.tag)) add("inv9-fork-net", `${r.member} is put on ${network.name}`);
      if (net.egress !== false) add("inv9-fork-net", `${r.member} has egress ${JSON.stringify(net.egress)}`);
      if (net.ip !== planned?.new) add("inv9-fork-net", `${r.member} has ${net.ip}, planned ${planned?.new}`);
    }
    if (fork.nets.length === 0) add("inv9-fork-net", `${r.member} has no net`);
  }
}

export function check(w: World, state: string, expect: Expect = {}): Violation[] {
  const { cluster } = w;
  const violations: Violation[] = [];
  const add = (name: string, detail: string) => { violations.push({ check: name, detail }); };
  const all = journals(state);
  const tags = new Set(all.map((j) => j.tag));
  const attention = all.some((j) => j.outcome === "attention");
  if (attention && !expect.attention) add("attention-unwarranted", all.flatMap((j) => j.errors).join("; "));

  // Attention excuses what is left undone only where something could justify it.
  if (!attention || !expect.attention) {
    for (const [id, name] of cluster.originals) {
      const m = cluster.machinesById.get(id);
      if (!m) { add("inv1-original-running", `${name} is gone`); continue; }
      if (m.phase !== "running" || m.wanted !== "running") add("inv1-original-running", `${name} is ${m.phase}, wanted ${m.wanted}`);
      const agent = m.agent.current();
      if (agent?.gate && !expect.gateLeftToWatchdog) add("inv1-gate", `${name}'s agent holds a gate in ${agent.generation}`);
    }
    for (const j of all) {
      if (j.outcome === "running") add("outcome", `${j.id} is still running`);
      if (j.outcome !== "rolled-back" && j.outcome !== "removed") continue;
      const left = cluster.items().filter((i) => i.tags.includes(j.tag) && !w.untouched.has(i.id));
      if (left.length) add("inv2-leftover", left.map((i) => `${i.kind} ${i.name} ${i.labels["parallax-key"] ?? ""}`).join(", "));
    }
  }

  for (const [id, before] of w.untouched) {
    const after = snapshot(cluster, id);
    if (after !== before) add("inv3-foreign-changed", `${before} became ${after}`);
  }

  const made = new Set<string>();
  for (const r of cluster.log) {
    const args = r.args as { key?: string; tag?: string; mark?: { key: string; tag: string } } | undefined;
    const mark = r.method === "createFork" ? args?.mark : args;
    if (r.method === "createNetwork" || r.method === "capture" || r.method === "copyDisk" || r.method === "createFork") {
      const once = `${r.method} ${mark?.tag} ${mark?.key}`;
      if (made.has(once)) add("inv11-repeat", once);
      made.add(once);
    }
    if (!MUTATING.has(r.method)) continue;
    const original = cluster.originals.has(r.target);
    const ours = r.tags.some((t) => tags.has(t)) && !w.untouched.has(r.target);
    if (r.method === "agent.Release" && !original) add("inv7-release-fork", `Release to ${r.member} ${r.target}`);
    if (["pause", "resume", "agent.Arm", "agent.Release"].includes(r.method)) {
      if (!original && !ours && r.method !== "agent.Release") add("inv3-foreign-request", `${r.method} ${r.target}`);
    } else if (["stop", "removeMachine", "removeDisk", "removePoint", "removeNetwork", "exec"].includes(r.method)) {
      // Something already gone has no tags to judge by.
      if (!ours && (r.tags.length > 0 || w.untouched.has(r.target))) add("inv3-foreign-request", `${r.method} ${r.target}`);
    }
  }

  // What is removed was made by a request that had this very answer: marks alone give nobody a thing, unless the caller says so.
  const given = new Set(cluster.log.filter((r) => r.ok && MAKES.has(r.method)).map((r) => (typeof r.answer === "string" ? r.answer : (r.answer as PointView).id)));
  for (const r of cluster.log) {
    if (REMOVING.has(r.method) && !r.adopt && r.tags.some((t) => t.startsWith("parallax-op-")) && !given.has(r.target)) add("inv13-remove-by-marks", `${r.method} ${r.target}, which no answer had named`);
  }

  // A pause has no name on it. A resume is asked only of an original whose pause the cluster answered with a yes to the one who asked, in the same run (inv12-other-run above), that was not read as
  // meant to run since, and whose resume was not asked before: or unless the caller gave its word that nobody else pauses these machines. One that was asked before is asked once more, and only once,
  // if that first one had the cluster's clear no, other than the no that says the machine is not paused, and a read begun after that no still showed the pause.
  for (const r of cluster.log) {
    if (r.method !== "resume" || r.exclusive || !cluster.originals.has(r.target)) continue;
    const reads = (from: number) => cluster.log.filter((seen) => seen.method === "machine" && seen.target === r.target && seen.ok && seen.start > from && seen.end! < r.start);
    const runs = (from: number) => reads(from).some((seen) => (seen.answer as MachineView).wanted === "running");
    const owned = cluster.log.some((p) => {
      if (p.method !== "pause" || p.target !== r.target || !p.ok || p.end! >= r.start || runs(p.end!)) return false;
      const asked = cluster.log.filter((before) => before.method === "resume" && before.target === r.target && before.start > p.end! && before.start < r.start);
      if (asked.length === 0) return true;
      const [first] = asked;
      return asked.length === 1 && first!.no === true && first!.code !== "wrong-phase" && first!.end! < r.start && reads(first!.end!).some((seen) => (seen.answer as MachineView).wanted === "paused");
    });
    if (!owned) add("inv12-resume-unowned", `${r.member} was asked to resume, and its pause was not this operation's to end, or no longer`);
  }

  for (const journal of all) ordering(w, journal, cluster.log, add);
  return violations;
}
