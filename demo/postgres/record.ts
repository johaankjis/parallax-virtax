/**
 * What the files of one attempt have to be, field by field, and what they have to say about each other. `judge.ts` judges what was observed; this is about
 * whether it can have been observed: by this attempt, of its fork and its originals, in its order.
 */
import { like, list, flag, one, record, said, text, time, whole, type Shape } from "../../bench/shape.ts";
import {
  IDLE_APP, MEMBERS, REPLICAS, WRITER_APP, compareLsn, parseLsn, probeAnswer,
  type AttemptIdentity, type AttemptMeta, type BranchObservation, type FreshConnectionObservation, type IsolationObservation, type MigrationObservation, type WorkloadStats,
} from "./types.ts";

const lsn: Shape = (value, at) => (typeof value === "string" && parseLsn(value) !== null ? undefined : `${at} is ${JSON.stringify(value)}, not a position in the log`);
const address = like(/^\d{1,3}(\.\d{1,3}){3}$/, "an address"), port = whole(1, 65535), pid = whole(1), token = like(/^challenge-(?:fork|orig)-.+-[0-9a-f]{12}$/, "the mark of a branch");
const member = one(...MEMBERS), md5 = like(/^[0-9a-f]{32}$/, "a checksum"), zero = one(0);
const session = { pid, applicationName: said, clientAddr: address, clientPort: port, backendStart: time };
const rows = record({ count: whole(1), first: one(1), last: whole(1), gaps: zero, repeats: zero, wrongValues: zero });
const table: Shape = (value, at) => ((value as { exists?: unknown } | null)?.exists === false ? record({ exists: one(false), rowCount: zero, checksum: one(null) }) : record({ exists: one(true), rowCount: whole(1), checksum: md5 }))(value, at);
const replica = (name: string) => record({
  member: one(name), inRecovery: one(true), walReceiver: record({ pid, status: one("streaming"), senderHost: said }), lastReplayLsn: lsn, workload: rows, sacrificialTable: table, markers: list(said),
});
const process = { pid, alive: one(true), startTime: like(/^[1-9]\d*$/, "the time a process began") };
const observation = (branch: string) => record({
  version: one(1), capturedAt: time, branch: one(branch), errors: (value, at) => (Array.isArray(value) && value.length === 0 ? undefined : `${at} is not empty: it was not observed whole`),
  primary: record({
    systemIdentifier: like(/^[1-9]\d*$/, "the identifier of a cluster"), timeline: whole(1), currentLsn: lsn, workload: rows, sacrificialTable: table, markers: list(said),
    replication: list(record({ ...session, state: one("streaming"), sentLsn: lsn, replayLsn: lsn })), clientSessions: list(record({ ...session, state: one("active", "idle", "idle in transaction") })),
  }),
  replicas: record({ "pg-2": replica("pg-2"), "pg-3": replica("pg-3") }),
  client: record({ writer: record({ ...process, lastAckSeq: whole(1), lastAckBackendPid: pid, logLines: whole(1), logBreaks: zero }), idle: record({ ...process, lastBackendPid: pid }) }),
  evidenceOf: token,
});
const probe = { from: member, target: like(/^[0-9.]+:\d+$/, "an address and a port"), outcome: one("connected", "refused", "blocked", "error"), detail: said, code: whole(0, 255), stderr: text };

/** By their names in `EVIDENCE_FILES`. */
const SHAPES: Readonly<Record<string, Shape>> = {
  meta: record({
    version: one(1), attempt: said, forkChallengeToken: token, originalChallengeToken: token, forkProgressLsn: lsn, originalProgressLsn: lsn, expectedOriginalChecksum: md5, expectedOriginalRowCount: whole(1), expectedForkPg1Ip: address,
    originalProbes: list(record({ member, from: member, host: address, port })), operation: like(/^op-[0-9a-f]{16}$/, "an operation"), evidenceOf: token,
  }),
  beforeFork: observation("original-before"), forkInitial: observation("fork-initial"), forkAfterOps: observation("fork-after"), originalInitial: observation("original-initial"), originalAfterFork: observation("original-after"),
  freshConnection: record({ ok: one(true), serverAddr: address, serverPort: port, backendPid: pid, error: one(null), evidenceOf: token }),
  isolation: record({ controls: list(record(probe)), internet: record(probe), originals: list(record({ ...probe, member })), evidenceOf: token }),
  migration: record({ addedColumn: flag, rewrittenRows: whole(1), dropped: flag, dropLsn: lsn, error: one(null), evidenceOf: token }),
};

type Seen = BranchObservation & { primary: NonNullable<BranchObservation["primary"]>; client: NonNullable<BranchObservation["client"]>; replicas: Record<(typeof REPLICAS)[number], NonNullable<BranchObservation["replicas"]["pg-2"]>> };
interface Whole {
  readonly meta: AttemptMeta & { forkProgressLsn: string; originalProgressLsn: string; expectedOriginalRowCount: number };
  readonly beforeFork: Seen; readonly forkInitial: Seen; readonly forkAfterOps: Seen; readonly originalInitial: Seen; readonly originalAfterFork: Seen;
  readonly freshConnection: FreshConnectionObservation; readonly isolation: IsolationObservation; readonly migration: MigrationObservation & { dropLsn: string };
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (values: readonly string[]) => [...values].sort();
const before = (a: string, b: string) => compareLsn(a, b)! < 0;

/** What is wrong with the files of an attempt; empty if they can be what it says that they are. A file that is not there is `null`. */
export function recordProblems(files: Readonly<Record<string, unknown>>, about: AttemptIdentity): string[] {
  const wrong = Object.entries(SHAPES).flatMap(([key, shape]) => (files[key] === null || files[key] === undefined ? [`missing ${key}`] : shape(files[key], key) ?? []));
  if (wrong.length > 0) return wrong; // what they say about each other can then not be asked
  const f = files as unknown as Whole, { meta } = f, problems: string[] = [];
  const must = (good: boolean, what: string) => { if (!good) problems.push(what); };

  must(meta.attempt === about.attempt && meta.operation === about.operation, `meta is of ${meta.attempt}, ${String(meta.operation)}, not of ${about.attempt}, ${about.operation}`);
  must(meta.expectedForkPg1Ip === about.forkPg1Ip, `meta expects the fork's pg-1 at ${String(meta.expectedForkPg1Ip)}, not at ${about.forkPg1Ip}`);
  must(meta.forkChallengeToken.startsWith(`challenge-fork-${about.attempt}-`) && meta.originalChallengeToken === meta.forkChallengeToken.replace("challenge-fork-", "challenge-orig-"), "the marks of the two branches are not those of this attempt");
  for (const key of Object.keys(SHAPES)) must((files[key] as { evidenceOf: string }).evidenceOf === meta.forkChallengeToken, `${key} is not of this attempt`);
  must(same(meta.originalProbes!.map((p) => [p.member, p.from, p.host, p.port]), about.probes.map((p) => [p.member, p.from, p.host, p.port])), "the plan of the probes is not that of the originals of this fork");

  const steps = ["beforeFork", "forkInitial", "forkAfterOps", "originalInitial", "originalAfterFork"] as const, base = f.beforeFork;
  steps.slice(1).forEach((key, i) => must(Date.parse(f[key].capturedAt) >= Date.parse(f[steps[i]!].capturedAt), `${key} was not observed after the step before it`));

  for (const key of steps) {
    const { primary: p, replicas, client: c } = f[key], b = base.primary;
    must(p.systemIdentifier === b.systemIdentifier && p.timeline === b.timeline, `${key} is of another cluster or timeline`);
    // The same server processes with the same connections in every observation: a fork has them as they were, and an original goes on with them.
    const who = (list: readonly { pid: number; applicationName: string; clientAddr: string | null; clientPort: number | null; backendStart: string }[]) => list.map((r) => [r.applicationName, r.pid, r.clientAddr, r.clientPort, r.backendStart].join()).sort();
    must(same(sorted(p.replication.map((r) => r.applicationName)), [...REPLICAS]) && same(who(p.replication), who(b.replication)), `${key} does not have the two replication connections, unchanged`);
    must(same(sorted(p.clientSessions.map((s) => s.applicationName)), sorted([WRITER_APP, IDLE_APP])) && same(who(p.clientSessions), who(b.clientSessions)), `${key} does not have the two sessions of the client, unchanged`);
    must(new Set([...p.replication, ...p.clientSessions].map((r) => r.pid)).size === 4, `${key}: two connections of one server process`);
    // And from where: the client's sessions from the client, each replica's receiver from that replica, by the addresses they had when they connected.
    must(p.clientSessions.every((s) => s.clientAddr === about.addresses.client) && p.replication.every((r) => r.clientAddr === about.addresses[r.applicationName as (typeof REPLICAS)[number]]), `${key}: a connection does not come from the member of the group that it is of`);
    for (const r of p.replication) must(!before(r.sentLsn!, r.replayLsn!), `${key}: ${r.applicationName} has replayed what was not sent`);
    // The replicas are read before the primary, and its position in the log last of all (`observeBranch`): nothing that this look saw can lie beyond it.
    for (const r of p.replication) must(!before(p.currentLsn, r.sentLsn!), `${key}: ${r.applicationName} was sent what the primary had not written`);
    for (const name of REPLICAS) must(!before(p.currentLsn, replicas[name].lastReplayLsn!) && replicas[name].workload.last <= p.workload.last, `${key}: ${name} is ahead of the primary, in its log or in its rows`);
    must(same([c.writer.pid, c.writer.startTime, c.idle.pid, c.idle.startTime], [base.client.writer.pid, base.client.writer.startTime, base.client.idle.pid, base.client.idle.startTime]) && c.writer.pid !== c.idle.pid, `${key}: other processes of the client`);
    must(c.writer.lastAckBackendPid === p.clientSessions.find((s) => s.applicationName === WRITER_APP)?.pid && c.idle.lastBackendPid === p.clientSessions.find((s) => s.applicationName === IDLE_APP)?.pid, `${key}: the client's own log names other server processes`);
    // The client is read before the database.
    must(c.writer.logLines === c.writer.lastAckSeq && c.writer.lastAckSeq! <= p.workload.last, `${key}: the client's log is not whole, or has rows that the database does not have`);
    for (const [name, { workload: w }] of [["pg-1", p], ...Object.entries(replicas)] as [string, { workload: WorkloadStats }][]) must(w.count === w.last, `${key}: ${name} has ${w.count} rows up to row ${w.last}`);
    for (const name of REPLICAS) must(same(replicas[name].walReceiver, base.replicas[name].walReceiver), `${key}: another receiver on ${name}`);

    const servers = [["pg-1", p] as const, ...REPLICAS.map((name) => [name, replicas[name]] as const)];
    for (const [name, server] of servers) {
      const gone = key === "forkAfterOps", t = server.sacrificialTable;
      must(gone ? !t.exists : t.exists && t.rowCount === meta.expectedOriginalRowCount && t.checksum === meta.expectedOriginalChecksum, `${key}: the table on ${name} is not as ${gone ? "the migration leaves it" : "before the fork"}`);
      const own = { beforeFork: [], forkInitial: [], forkAfterOps: ["fork"], originalInitial: ["orig"], originalAfterFork: ["orig"] }[key], old = base.primary.markers, more = server.markers.filter((m) => !old.includes(m));
      const progress = key === "forkAfterOps" ? "fork" : key === "originalAfterFork" ? "orig" : undefined;
      const mark = `progress-${progress}-${about.attempt}-`; // the name of the attempt in it, literally
      const wanted = [...own.map((branch) => (branch === "fork" ? meta.forkChallengeToken : meta.originalChallengeToken)), ...(progress === undefined ? [] : more.filter((m) => m.startsWith(mark) && /^[0-9a-f]{8}$/.test(m.slice(mark.length))).slice(0, 1))];
      must(old.every((m) => server.markers.includes(m)) && wanted.length === own.length + (progress === undefined ? 0 : 1) && same(sorted(more), sorted(wanted)) && same(sorted(server.markers), sorted(p.markers)) && new Set(server.markers).size === server.markers.length, `${key}: the marks on ${name} are not those of this moment`);
    }
  }
  // Each branch goes on from the state before the fork.
  for (const branch of [["beforeFork", "forkInitial", "forkAfterOps"], ["beforeFork", "originalInitial", "originalAfterFork"]] as const) branch.slice(1).forEach((key, i) => {
    const now = f[key], then = f[branch[i]!], at = (o: Seen) => [o.primary.currentLsn, ...REPLICAS.flatMap((name) => [o.replicas[name].lastReplayLsn!, o.primary.replication.find((r) => r.applicationName === name)?.sentLsn ?? "0/0", o.primary.replication.find((r) => r.applicationName === name)?.replayLsn ?? "0/0"])];
    const count = (o: Seen) => [o.primary.workload.last, ...REPLICAS.map((name) => o.replicas[name].workload.last), o.client.writer.lastAckSeq!];
    must(at(now).every((n, x) => !before(n, at(then)[x]!)) && count(now).every((n, x) => n >= count(then)[x]!), `${key} is behind ${branch[i]}`);
    // And its primary has all that anybody had at the look before.
    must(at(then).every((was) => !before(now.primary.currentLsn, was)) && count(then).every((was) => now.primary.workload.last >= was), `the primary of ${key} is behind what ${branch[i]} saw`);
  });
  for (const [marker, first, last] of [["forkProgressLsn", "forkInitial", "forkAfterOps"], ["originalProgressLsn", "originalInitial", "originalAfterFork"]] as const) {
    must(before(f[first].primary.currentLsn, meta[marker]) && !before(f[last].primary.currentLsn, meta[marker]), `${marker} is not between the two looks at that branch`);
  }

  const { migration, freshConnection: fresh, isolation } = f, own = `${about.forkPg1Ip}:${about.port}`;
  must(migration.addedColumn && migration.dropped && migration.rewrittenRows === meta.expectedOriginalRowCount, `the migration rewrote ${migration.rewrittenRows} of ${meta.expectedOriginalRowCount} rows, or did not end`);
  must(before(f.forkInitial.primary.currentLsn, migration.dropLsn) && before(migration.dropLsn, meta.forkProgressLsn), "the migration is not between the first look at the fork and its progress mark");
  must(`${fresh.serverAddr}:${fresh.serverPort}` === own, `the new connection went to ${fresh.serverAddr}:${fresh.serverPort}, not to ${own}`);
  // A new connection has a server process of its own: none of the four that were carried over, which every look at the fork names.
  must(![f.forkInitial, f.forkAfterOps].some((o) => [...o.primary.clientSessions, ...o.primary.replication].some((s) => s.pid === fresh.backendPid)), "the new connection is an old one");
  // What a probe ended with, and what that means: the outcome is not a word of its own.
  for (const p of [...isolation.controls, isolation.internet, ...isolation.originals]) {
    const means = probeAnswer(p.code, p.stderr);
    must(means.outcome === p.outcome && means.detail === p.detail && (p.code !== 0 || p.stderr === ""), `the probe of ${p.target} from ${p.from} is said to be ${p.outcome} (${p.detail}), and ended with ${p.code}${p.stderr && `: ${p.stderr}`}`);
  }
  must(same(sorted(isolation.controls.map((c) => c.from)), ["client", "pg-2"]) && isolation.controls.every((c) => c.target === own && c.outcome === "connected"), `the controls are not one each from client and pg-2 that reached ${own}`);
  must(isolation.internet.from === "client" && isolation.internet.target === about.internet && isolation.internet.outcome === "blocked", `the probe of the internet is not one from client of ${about.internet} without an answer`);
  must(same(sorted(isolation.originals.map((p) => `${p.member} ${p.from} ${p.target}`)), sorted(about.probes.map((p) => `${p.member} ${p.from} ${p.host}:${p.port}`))) && isolation.originals.every((p) => p.outcome === "blocked"), "the originals were not each tried, without an answer");
  return problems;
}
