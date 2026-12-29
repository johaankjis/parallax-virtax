/** Tampering with the files of a PostgreSQL attempt: every field of every file, taken away, emptied, of another kind, doubled and changed. Needs no PostgreSQL. */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EVIDENCE_FILES, REQUIRED_CHECKS, judgeAttemptDir } from "./judge.ts";
import { recordProblems } from "./record.ts";
import { originalProbes, type AttemptIdentity } from "./types.ts";

type Any = any; // eslint-disable-line -- records are taken apart field by field
const OLD = { "pg-1": "10.64.0.11", "pg-2": "10.64.0.12", "pg-3": "10.64.0.13", client: "10.64.0.14" }, NEW = "10.70.1.11", SUM = "52eb61ff684bff14f3e2a92865fc5a1a";
const about: AttemptIdentity = { attempt: "attempt-3", operation: "op-0123456789abcdef", forkPg1Ip: NEW, port: 5432, probes: originalProbes(OLD, 5432), internet: "1.1.1.1:443", addresses: OLD };
const token = "challenge-fork-attempt-3-4637a3da908c", other = "challenge-orig-attempt-3-4637a3da908c";

/** As real servers answer: compare the observations of the same names in postgres.test.ts, which this judge has to accept as well. */
function healthy(): Record<string, Any> {
  const look = (branch: string, second: number, last: number, lsn: string, more: string[], table: boolean) => {
    const workload = () => ({ count: last, first: 1, last, gaps: 0, repeats: 0, wrongValues: 0 }), markers = () => ["progress-orig-attempt-2-0badcafe", ...more];
    const sacrificialTable = () => (table ? { exists: true, rowCount: 50, checksum: SUM } : { exists: false, rowCount: 0, checksum: null });
    const sql = (applicationName: string, pid: number, clientPort: number, clientAddr: string) => ({ pid, applicationName, clientAddr, clientPort, backendStart: `2026-12-26T06:12:03.${pid}925Z` });
    const replica = (member: string, pid: number) => ({ member, inRecovery: true, walReceiver: { pid, status: "streaming", senderHost: "pg-1" }, lastReplayLsn: lsn, workload: workload(), markers: markers(), sacrificialTable: sacrificialTable() });
    return {
      version: 1, capturedAt: `2026-12-26T06:12:${10 + second}.382Z`, branch, errors: [], evidenceOf: token,
      primary: {
        systemIdentifier: "7723491500381970698", timeline: 1, currentLsn: lsn, workload: workload(), markers: markers(), sacrificialTable: sacrificialTable(),
        replication: [sql("pg-2", 306, 57992, OLD["pg-2"]), sql("pg-3", 288, 57984, OLD["pg-3"])].map((row) => ({ ...row, state: "streaming", sentLsn: lsn, replayLsn: lsn })),
        clientSessions: [sql("parallax-idle", 361, 58004, OLD.client), sql("parallax-writer", 350, 57998, OLD.client)].map((row) => ({ ...row, state: "idle" })),
      },
      replicas: { "pg-2": replica("pg-2", 205), "pg-3": replica("pg-3", 186) },
      client: { writer: { pid: 338, alive: true, startTime: "81388333", lastAckSeq: last, lastAckBackendPid: 350, logLines: last, logBreaks: 0 }, idle: { pid: 342, alive: true, startTime: "81388334", lastBackendPid: 361 } },
    };
  };
  const answer = (from: string, target: string, outcome: string) => ({ from, target, outcome, detail: outcome === "connected" ? "connected" : "timed out", code: outcome === "connected" ? 0 : 124, stderr: "" });
  return {
    meta: {
      version: 1, attempt: "attempt-3", forkChallengeToken: token, originalChallengeToken: other, forkProgressLsn: "0/4005000", originalProgressLsn: "0/4005500", expectedOriginalChecksum: SUM, expectedOriginalRowCount: 50, expectedForkPg1Ip: NEW,
      originalProbes: originalProbes(OLD, 5432), operation: about.operation, evidenceOf: token,
    },
    beforeFork: look("original-before", 0, 5, "0/4001000", [], true),
    forkInitial: look("fork-initial", 1, 6, "0/4002000", [], true),
    forkAfterOps: look("fork-after", 2, 13, "0/4006000", [token, "progress-fork-attempt-3-58f7b8b6"], false),
    originalInitial: look("original-initial", 3, 30, "0/4004000", [other], true),
    originalAfterFork: look("original-after", 4, 33, "0/4007000", [other, "progress-orig-attempt-3-0a1b2c3d"], true),
    freshConnection: { ok: true, serverAddr: NEW, serverPort: 5432, backendPid: 569, error: null, evidenceOf: token },
    isolation: {
      controls: [answer("client", `${NEW}:5432`, "connected"), answer("pg-2", `${NEW}:5432`, "connected")], internet: answer("client", "1.1.1.1:443", "blocked"),
      originals: about.probes.map((p) => ({ ...answer(p.from, `${p.host}:${p.port}`, "blocked"), member: p.member })), evidenceOf: token,
    },
    migration: { addedColumn: true, rewrittenRows: 50, dropped: true, dropLsn: "0/4004800", error: null, evidenceOf: token },
  };
}

/**
 * Whose value can be another one, and the files are still such as an attempt leaves: each has to be there and of its kind all the same. They are not without
 * bounds: a time or a position in the log lies between what came before and after it, and the new connection's process is none of those that were there. The
 * test below this one has a change beyond each of those bounds.
 */
const FREE: readonly RegExp[] = [/\.capturedAt$/, /Lsn$/, /freshConnection\.backendPid$/];

test("whatever is taken from, added to or changed in the files of an attempt is refused", () => {
  assert.deepEqual(recordProblems(healthy(), about), []);
  let changes = 0;
  const missed: string[] = [], tried = (what: string, change: (files: Any) => void) => {
    const files = healthy();
    change(files);
    changes += 1;
    if (recordProblems(files, about).length === 0) missed.push(what);
  };
  const walk = (value: Any, path: (string | number)[]) => {
    const name = path.join("."), key = path.at(-1)!, set = (to: Any) => (files: Any) => { path.slice(0, -1).reduce((o: Any, k) => o[k], files)[key] = to; }, drop = (files: Any) => {
      const parent = path.slice(0, -1).reduce((o: Any, k) => o[k], files);
      if (Array.isArray(parent)) parent.splice(key as number, 1);
      else delete parent[key];
    };
    if (path.length > 0) {
      tried(`${name} gone`, drop);
      if (value !== null) tried(`${name} null`, set(null));
      for (const to of [{}, [], "", -1, 1.5, "alien", true]) if (typeof to !== typeof value || Array.isArray(to) !== Array.isArray(value)) tried(`${name} = ${JSON.stringify(to)}`, set(to));
    }
    if (Array.isArray(value)) {
      if (value.length > 0) tried(`${name} doubled`, (files) => { path.reduce((o: Any, k) => o[k], files).push(value[0]); });
      value.forEach((v, i) => walk(v, [...path, i]));
    } else if (value !== null && typeof value === "object") {
      if (path.length > 0) tried(`${name} has more`, (files) => { path.reduce((o: Any, k) => o[k], files).more = 1; });
      for (const [k, v] of Object.entries(value)) walk(v, [...path, k]);
    } else if (typeof value === "string") {
      if (value !== "") tried(`${name} blank`, set(""));
      if (!FREE.some((free) => free.test(name))) tried(`${name} changed`, set(/\d$/.test(value) ? value.replace(/\d$/, (d) => String((Number(d) + 1) % 10)) : `${value}x`));
    } else if (typeof value === "number") {
      tried(`${name} zero or below`, set(value === 0 ? -1 : 0));
      if (!FREE.some((free) => free.test(name))) for (const to of [value + 1, value - 1]) tried(`${name} = ${to}`, set(to));
    } else if (typeof value === "boolean") tried(`${name} turned`, set(!value));
  };
  walk(healthy(), []);
  assert.deepEqual(missed, [], `${missed.length} of ${changes}`);
  assert.ok(changes > 5000, String(changes));
});

// The review of d152f7d: each of these was accepted, as a field that could be anything.
test("what a field says against another, or beyond what bounds it, is refused", () => {
  const cases: [string, (f: Any) => void, RegExp][] = [
    ["blocked, and it says connected", (f) => { f.isolation.internet.detail = "connected"; }, /the probe of 1\.1\.1\.1:443 from client is said to be blocked \(connected\)/],
    ["blocked, and it was refused", (f) => { f.isolation.originals[0].detail = "bash: connect: Connection refused"; }, /is said to be blocked \(bash: connect: Connection refused\)/],
    ["blocked, and what it ended with was a refusal", (f) => { Object.assign(f.isolation.originals[0], { code: 1, stderr: "bash: connect: Connection refused", detail: "bash: connect: Connection refused" }); }, /is said to be blocked/],
    ["blocked, and it ended well", (f) => { f.isolation.originals[1].code = 0; }, /is said to be blocked \(timed out\), and ended with 0/],
    ["a control that connected, and it says timed out", (f) => { f.isolation.controls[0].detail = "timed out"; }, /is said to be connected \(timed out\)/],
    ["a control that connected, and ended with the time up", (f) => { f.isolation.controls[0].code = 124; }, /is said to be connected \(connected\), and ended with 124/],
    ["a control that connected, and said something", (f) => { f.isolation.controls[1].stderr = "bash: connect: No route to host"; }, /is said to be connected/],
    ["no route, kept as it ended, is blocked", (f) => { Object.assign(f.isolation.internet, { code: 1, stderr: "bash: connect: No route to host", detail: "bash: connect: No route to host" }); }, /^$/],
    ["the new connection is a replica's", (f) => { f.freshConnection.backendPid = f.forkAfterOps.primary.replication[0].pid; }, /the new connection is an old one/],
    ["the new connection is the writer's", (f) => { f.freshConnection.backendPid = f.forkInitial.primary.clientSessions[1].pid; }, /the new connection is an old one/],
    ["a session in a state that is none", (f) => { f.originalAfterFork.primary.clientSessions[0].state = "idle-garbage"; }, /state is "idle-garbage", not "active" or "idle" or "idle in transaction"/],
    ["a session in a transaction that failed", (f) => { f.forkAfterOps.primary.clientSessions[1].state = "idle in transaction (aborted)"; }, /state is /],
    ["a session at work", (f) => { f.forkAfterOps.primary.clientSessions[1].state = "active"; }, /^$/],
    ["the fork's progress mark without the attempt", (f) => { for (const server of [f.forkAfterOps.primary, ...Object.values<Any>(f.forkAfterOps.replicas)]) server.markers[2] = "progress-fork-58f7b8b6"; }, /the marks on pg-1 are not those of this moment/],
    ["the fork's progress mark of another attempt", (f) => { for (const server of [f.forkAfterOps.primary, ...Object.values<Any>(f.forkAfterOps.replicas)]) server.markers[2] = "progress-fork-attempt-4-58f7b8b6"; }, /the marks on pg-1 are not those of this moment/],
    ["the originals' progress mark without the attempt", (f) => { for (const server of [f.originalAfterFork.primary, ...Object.values<Any>(f.originalAfterFork.replicas)]) server.markers[2] = "progress-orig-0a1b2c3d"; }, /originalAfterFork: the marks on pg-1/],
    ["sessions from a host that is no member, in every look", (f) => { for (const look of Object.values<Any>(f)) if (look.primary) look.primary.clientSessions[0].clientAddr = "10.99.99.9"; }, /beforeFork: a connection does not come from the member of the group that it is of/],
    ["a replica's receiver from the client's address, in every look", (f) => { for (const look of Object.values<Any>(f)) if (look.primary) look.primary.replication[0].clientAddr = OLD.client; }, /a connection does not come from the member/],
    ["sent and replayed beyond the primary's log at that look", (f) => { f.forkInitial.primary.replication[0].replayLsn = f.forkInitial.primary.replication[0].sentLsn = "0/4006000"; }, /forkInitial: pg-2 was sent what the primary had not written/],
    ["a replica beyond the primary's log at the last look at the fork", (f) => { f.forkAfterOps.replicas["pg-2"].lastReplayLsn = "FFFFFFFF/FFFFFFFF"; }, /forkAfterOps: pg-2 is ahead of the primary/],
    ["a replica beyond the primary's log at the last look at the originals", (f) => { f.originalAfterFork.replicas["pg-3"].lastReplayLsn = "0/4007001"; }, /originalAfterFork: pg-3 is ahead of the primary/],
    ["a replica with more rows than the primary, before the fork and in it", (f) => { for (const look of [f.beforeFork, f.forkInitial]) look.replicas["pg-2"].workload.count = look.replicas["pg-2"].workload.last = 7; }, /beforeFork: pg-2 is ahead of the primary.*the primary of forkInitial is behind what beforeFork saw/],
    ["a replica before the fork beyond the log of the fork's first look", (f) => { f.beforeFork.replicas["pg-2"].lastReplayLsn = "F/FFFFFFFF"; }, /is behind|ahead of the primary/],
    ["the primary's log at the last look before its progress mark", (f) => { f.forkAfterOps.primary.currentLsn = "0/4004900"; for (const r of f.forkAfterOps.primary.replication) r.sentLsn = r.replayLsn = "0/4004900"; for (const r of Object.values<Any>(f.forkAfterOps.replicas)) r.lastReplayLsn = "0/4004900"; }, /forkProgressLsn is not between the two looks/],
    ["a look that was taken before the one before it", (f) => { f.forkAfterOps.capturedAt = "2026-12-26T06:12:10.900Z"; }, /forkAfterOps was not observed after the step before it/],
  ];
  for (const [what, change, found] of cases) {
    const files = healthy();
    change(files);
    assert.match(recordProblems(files, about).join("; "), found, what);
  }
  for (const addresses of [{ ...OLD, client: "10.64.0.99" }, { ...OLD, "pg-2": OLD["pg-3"], "pg-3": OLD["pg-2"] }]) assert.match(recordProblems(healthy(), { ...about, addresses }).join("; "), /does not come from the member/);
});

test("what an earlier judge accepted is refused, by the judgement of the directory", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parallax-pg-record-"));
  const judged = async (change: (files: Any) => void) => {
    const files = healthy();
    change(files);
    for (const [key, name] of Object.entries(EVIDENCE_FILES)) await writeFile(join(directory, name), JSON.stringify(files[key]));
    const verdicts = await judgeAttemptDir(directory, about);
    assert.deepEqual(verdicts.map((v) => v.name), REQUIRED_CHECKS);
    return verdicts.filter((v) => !v.ok);
  };
  try {
    assert.deepEqual(await judged(() => {}), []);
    const cases: [string, (f: Any) => void][] = [
      ["both sessions missing at the first look", (f) => { f.forkInitial.primary.clientSessions = []; }],
      ["another cluster after the fork", (f) => { f.originalInitial.primary.systemIdentifier = "7723491500381970699"; }],
      ["a log with gaps at the first look", (f) => { f.forkInitial.client.writer.logBreaks = 3; }],
      ["no row count before the fork", (f) => { delete f.beforeFork.primary.workload.last; }],
      ["the internet was not named", (f) => { delete f.isolation.internet.target; }],
      ["something else was tried for the internet", (f) => { f.isolation.internet.target = "255.255.255.255:443"; }],
      ["the controls reached an original", (f) => { for (const c of f.isolation.controls) c.target = `${OLD["pg-1"]}:5432`; }],
      ["one row of fifty rewritten", (f) => { f.migration.rewrittenRows = 1; }],
      ["the new connection without its port", (f) => { delete f.freshConnection.serverPort; }],
      ["replayed beyond the end of the log", (f) => { f.forkAfterOps.primary.currentLsn = "0/0"; }],
      ["replayed what was not sent", (f) => { f.forkAfterOps.primary.replication[0].sentLsn = "0/4001000"; }],
      ["of another attempt", (f) => { f.originalAfterFork.evidenceOf = "challenge-fork-attempt-2-4637a3da908c"; }],
      ["the first look at the fork twice, once as the originals'", (f) => { f.originalInitial = { ...f.forkInitial, branch: "original-initial", capturedAt: f.originalInitial.capturedAt }; }],
      ["the originals before the fork as after it", (f) => { f.originalAfterFork = { ...f.beforeFork, branch: "original-after", capturedAt: f.originalAfterFork.capturedAt }; }],
      ["the fork's mark was there before the fork", (f) => { f.beforeFork.primary.markers.push(token); }],
      ["the plan and the probes are both of other addresses", (f) => { f.meta.originalProbes[0].host = "10.64.0.99"; f.isolation.originals[0].target = "10.64.0.99:5432"; }],
    ];
    for (const [what, change] of cases) assert.ok((await judged(change)).some((v) => v.name === "evidence-association"), what);
    for (const change of [{ attempt: "attempt-4" }, { operation: "op-0123456789abcde0" }, { forkPg1Ip: "10.70.1.12" }, { port: 5433 }, { internet: "8.8.8.8:443" }, { probes: originalProbes({ ...OLD, "pg-3": "10.64.0.99" }, 5432) }]) {
      assert.notDeepEqual(recordProblems(healthy(), { ...about, ...change }), [], JSON.stringify(change));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
