/**
 * Pure judge functions over saved PostgreSQL observations.
 * Any missing or unreadable input yields ok:false with "missing" in detail, never a pass.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { recordProblems } from "./record.ts";
import {
  IDLE_APP,
  MEMBERS,
  REPLICAS,
  WRITER_APP,
  compareLsn,
  type ActivityRow,
  type AttemptIdentity,
  type AttemptMeta,
  type BranchCheckEvidence,
  type BranchObservation,
  type FreshConnectionObservation,
  type IsolationObservation,
  type JudgeVerdict,
  type MigrationObservation,
  type ReplicationRow,
  type WorkloadStats,
} from "./types.ts";

export const EVIDENCE_FILES = {
  meta: "meta.json",
  beforeFork: "before-fork.json",
  forkInitial: "fork-initial.json",
  forkAfterOps: "fork-after.json",
  originalInitial: "original-initial.json",
  originalAfterFork: "original-after.json",
  freshConnection: "fresh-connection.json",
  isolation: "isolation.json",
  migration: "migration.json",
} as const;

export const ALL_EVIDENCE_FILENAMES: readonly string[] = Object.values(EVIDENCE_FILES);

function verdict(name: string, ok: boolean, detail: string, mandatory = true): JudgeVerdict {
  return { name, ok, detail, mandatory };
}

/** A number that was read, not one that is missing: with `undefined` every comparison is false, and what is not there would pass. */
const whole = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

function findSingleRepl(rows: readonly ReplicationRow[], app: string): ReplicationRow | null {
  const matches = rows.filter((r) => r.applicationName === app);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function findSingleSession(rows: readonly ActivityRow[], app: string): ActivityRow | null {
  const matches = rows.filter((r) => r.applicationName === app);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function missingServers(...observations: readonly (readonly [string, BranchObservation | null])[]): string[] {
  return observations.flatMap(([label, obs]) => [...(obs?.primary ? [] : [`${label} primary`]), ...REPLICAS.filter((r) => !obs?.replicas[r]).map((r) => `${label} ${r}`)]);
}

function checkReplicationIdentity(
  name: string,
  before: BranchObservation | null,
  after: BranchObservation | null,
  initial: BranchObservation | null,
): JudgeVerdict {
  const missing = missingServers(["before-fork", before], [`${name} initial`, initial], [name, after]);
  if (missing.length > 0) {
    return verdict(name, false, `missing observation: ${missing.join(", ")}`);
  }

  const bp = before!.primary!;
  const ap = after!.primary!;
  const problems: string[] = [];

  if (ap.systemIdentifier !== bp.systemIdentifier) {
    problems.push(`system_identifier changed (${bp.systemIdentifier} -> ${ap.systemIdentifier})`);
  }

  const snapshots: readonly { label: string; obs: BranchObservation }[] = [
    { label: "initial", obs: initial! },
    { label: "after", obs: after! },
  ];

  for (const r of REPLICAS) {
    const baseRow = findSingleRepl(bp.replication, r);
    if (!baseRow) {
      problems.push(`missing baseline pg_stat_replication row for ${r}`);
      continue;
    }
    if (baseRow.state !== "streaming") {
      problems.push(`baseline ${r} state is ${baseRow.state}, expected streaming`);
    }
    if (baseRow.clientPort === null) {
      problems.push(`baseline ${r} missing client_port`);
    }

    for (const snap of snapshots) {
      const row = findSingleRepl(snap.obs.primary!.replication, r);
      if (!row) {
        problems.push(`${snap.label} ${r} not present uniquely in pg_stat_replication`);
        continue;
      }
      if (row.state !== "streaming") {
        problems.push(`${snap.label} ${r} state=${row.state} (expected streaming)`);
      }
      if (row.pid !== baseRow.pid) {
        problems.push(`${snap.label} ${r} pid changed (${baseRow.pid} -> ${row.pid})`);
      }
      if (row.backendStart !== baseRow.backendStart) {
        problems.push(`${snap.label} ${r} backend_start changed (${baseRow.backendStart} -> ${row.backendStart})`);
      }
      if (row.clientPort !== baseRow.clientPort) {
        problems.push(`${snap.label} ${r} client_port changed (${String(baseRow.clientPort)} -> ${String(row.clientPort)})`);
      }
    }

    const receiver = before!.replicas[r]!.walReceiver?.pid;
    for (const { label, obs } of [{ label: "baseline", obs: before! }, ...snapshots]) {
      const rep = obs.replicas[r]!;
      if (!rep.inRecovery) problems.push(`${label} ${r} pg_is_in_recovery is false`);
      if (rep.walReceiver?.status !== "streaming") problems.push(`${label} ${r} wal_receiver status=${rep.walReceiver?.status ?? "missing"} (expected streaming)`);
      if (rep.walReceiver?.pid !== receiver) problems.push(`${label} ${r} wal_receiver pid changed (${String(receiver)} -> ${String(rep.walReceiver?.pid)})`);
    }
  }

  if (problems.length > 0) {
    return verdict(name, false, problems.join("; "));
  }
  const summary = REPLICAS.map((r) => {
    const row = findSingleRepl(ap.replication, r)!;
    return `${r}:pid=${row.pid},port=${String(row.clientPort)}`;
  }).join(", ");
  return verdict(name, true, `streaming unchanged (${summary})`);
}

function checkClientSession(
  name: string,
  before: BranchObservation | null,
  after: BranchObservation | null,
  initial: BranchObservation | null,
): JudgeVerdict {
  const missing: string[] = [];
  if (!initial?.primary) missing.push(`${name} initial primary`);
  if (!initial?.client) missing.push(`${name} initial client`);
  if (!before?.primary) missing.push("before-fork primary");
  if (!before?.client) missing.push("before-fork client");
  if (!after?.primary) missing.push(`${name} primary`);
  if (!after?.client) missing.push(`${name} client`);
  if (missing.length > 0) {
    return verdict(name, false, `missing observation: ${missing.join(", ")}`);
  }

  const bp = before!.primary!;
  const bc = before!.client!;
  const ap = after!.primary!;
  const ac = after!.client!;
  const problems: string[] = [];

  for (const app of [WRITER_APP, IDLE_APP]) {
    const baseSess = findSingleSession(bp.clientSessions, app);
    const curSess = findSingleSession(ap.clientSessions, app);
    if (!baseSess) {
      problems.push(`missing baseline session ${app}`);
      continue;
    }
    if (!curSess) {
      problems.push(`session ${app} disappeared on primary`);
      continue;
    }
    if (curSess.pid !== baseSess.pid) {
      problems.push(`${app} backend pid changed (${baseSess.pid} -> ${curSess.pid})`);
    }
    if (curSess.backendStart !== baseSess.backendStart) {
      problems.push(`${app} backend_start changed (${baseSess.backendStart} -> ${curSess.backendStart})`);
    }
    if (baseSess.clientPort === null || curSess.clientPort !== baseSess.clientPort) {
      problems.push(`${app} client_port changed (${String(baseSess.clientPort)} -> ${String(curSess.clientPort)})`);
    }
  }

  if (!bc.writer.alive || bc.writer.pid === null || !bc.writer.startTime) {
    problems.push("missing baseline writer process info");
  } else {
    if (!ac.writer.alive) problems.push("writer process is not alive");
    if (ac.writer.pid !== bc.writer.pid) problems.push(`writer pid changed (${bc.writer.pid} -> ${String(ac.writer.pid)})`);
    if (ac.writer.startTime !== bc.writer.startTime) {
      problems.push(`writer /proc startTime changed (${bc.writer.startTime} -> ${String(ac.writer.startTime)})`);
    }
  }

  if (!bc.idle.alive || bc.idle.pid === null || !bc.idle.startTime) {
    problems.push("missing baseline idle process info");
  } else {
    if (!ac.idle.alive) problems.push("idle client process is not alive");
    if (ac.idle.pid !== bc.idle.pid) problems.push(`idle pid changed (${bc.idle.pid} -> ${String(ac.idle.pid)})`);
    if (ac.idle.startTime !== bc.idle.startTime) {
      problems.push(`idle /proc startTime changed (${bc.idle.startTime} -> ${String(ac.idle.startTime)})`);
    }
  }

  const baseWriter = findSingleSession(bp.clientSessions, WRITER_APP);
  // Beyond the first look at the branch itself: rows between the baseline and the capture say nothing of what works after it.
  const ic = initial!.client!, first = ic.writer.lastAckSeq;
  if (!whole(bc.writer.lastAckSeq) || !whole(first) || !whole(ac.writer.lastAckSeq)) {
    problems.push("missing writer lastAckSeq");
  } else if (first < bc.writer.lastAckSeq || ac.writer.lastAckSeq <= first) {
    problems.push(`writer did not advance (before=${bc.writer.lastAckSeq}, initial=${first}, after=${ac.writer.lastAckSeq})`);
  }
  for (const what of ["writer", "idle"] as const) {
    if (!ic[what].alive || ic[what].pid !== bc[what].pid || ic[what].startTime !== bc[what].startTime) problems.push(`${what} process was not the same at the first look`);
  }
  if (ac.writer.logBreaks !== 0) {
    problems.push(`the writer's log has ${ac.writer.logBreaks} break(s) in its acknowledged rows`);
  }
  if (ac.writer.logLines !== ac.writer.lastAckSeq) {
    problems.push(`the writer's log has ${ac.writer.logLines} rows up to row ${String(ac.writer.lastAckSeq)}: it does not begin at the first`);
  }
  if (ac.writer.lastAckSeq !== null && ac.writer.lastAckSeq > ap.workload.last) {
    problems.push(`row ${ac.writer.lastAckSeq} was acknowledged and is not in the database (last ${ap.workload.last})`);
  }
  if (baseWriter && ac.writer.lastAckBackendPid !== baseWriter.pid) {
    problems.push(`writer log backend pid mismatch (expected ${baseWriter.pid}, got ${String(ac.writer.lastAckBackendPid)})`);
  }

  if (problems.length > 0) {
    return verdict(name, false, problems.join("; "));
  }
  return verdict(
    name,
    true,
    `writer pid=${ac.writer.pid} backend=${String(baseWriter?.pid)} seq=${bc.writer.lastAckSeq}->${first}->${ac.writer.lastAckSeq}; idle pid=${ac.idle.pid} intact`,
  );
}

function checkWorkloadStats(label: string, stats: WorkloadStats, minLastExclusive: number): string[] {
  const problems: string[] = [];
  if (![stats.count, stats.first, stats.last].every(whole)) return [`${label} has no row counts`];
  if (stats.count !== stats.last) problems.push(`${label} has ${stats.count} rows up to seq=${stats.last}`);
  if (stats.count <= 0) problems.push(`${label} has 0 rows`);
  if (stats.first !== 1) problems.push(`${label} first seq=${stats.first} (expected 1)`);
  if (stats.gaps !== 0) problems.push(`${label} has ${stats.gaps} gap(s)`);
  if (stats.repeats !== 0) problems.push(`${label} has ${stats.repeats} repeat(s)`);
  if (stats.wrongValues !== 0) problems.push(`${label} has ${stats.wrongValues} wrong value(s)`);
  if (stats.last <= minLastExclusive) {
    problems.push(`${label} last seq=${stats.last} did not advance past the first look, ${minLastExclusive}`);
  }
  return problems;
}

function checkRows(
  name: string,
  before: BranchObservation | null,
  after: BranchObservation | null,
  initial: BranchObservation | null,
): JudgeVerdict {
  const missing = missingServers(["before-fork", before], [`${name} initial`, initial], [name, after]);
  if (missing.length > 0) {
    return verdict(name, false, `missing observation: ${missing.join(", ")}`);
  }

  const preLast = before!.primary!.workload.last;
  // What the primary had at the first look: replicas past it have received rows that were written after it.
  const first = Math.max(preLast, initial!.primary!.workload.last);
  const problems: string[] = [];
  problems.push(...checkWorkloadStats("pg-1", after!.primary!.workload, first));
  for (const r of REPLICAS) {
    problems.push(...checkWorkloadStats(r, after!.replicas[r]!.workload, first));
  }

  if (problems.length > 0) {
    return verdict(name, false, problems.join("; "));
  }
  return verdict(
    name,
    true,
    `contiguous rows 1..${after!.primary!.workload.last} (pre-fork ${preLast}, first look ${first}), replicas at ${after!.replicas["pg-2"]!.workload.last}/${after!.replicas["pg-3"]!.workload.last}`,
  );
}

function checkProgress(
  name: string,
  markerLsn: string | null,
  after: BranchObservation | null,
): JudgeVerdict {
  const missing: string[] = [];
  if (!markerLsn) missing.push("progress marker LSN");
  if (!after?.primary) missing.push(`${name} primary`);
  for (const r of REPLICAS) {
    if (!after?.replicas[r]) missing.push(`${name} ${r}`);
  }
  if (missing.length > 0) {
    return verdict(name, false, `missing observation: ${missing.join(", ")}`);
  }

  const problems: string[] = [];
  for (const r of REPLICAS) {
    const replRow = findSingleRepl(after!.primary!.replication, r);
    if (!replRow?.replayLsn) {
      problems.push(`primary missing replay_lsn for ${r}`);
    } else {
      const cmp = compareLsn(replRow.replayLsn, markerLsn!);
      if (cmp === null || cmp < 0) {
        problems.push(`primary replay_lsn for ${r} (${replRow.replayLsn}) < marker (${markerLsn!})`);
      }
    }
    const repLsn = after!.replicas[r]!.lastReplayLsn;
    if (!repLsn) {
      problems.push(`${r} missing lastReplayLsn`);
    } else {
      const cmp = compareLsn(repLsn, markerLsn!);
      if (cmp === null || cmp < 0) {
        problems.push(`${r} lastReplayLsn (${repLsn}) < marker (${markerLsn!})`);
      }
    }
  }

  if (problems.length > 0) {
    return verdict(name, false, problems.join("; "));
  }
  return verdict(name, true, `both replicas replayed >= ${markerLsn!}`);
}

function checkForkChallengeOnly(meta: AttemptMeta | null, forkAfter: BranchObservation | null): JudgeVerdict {
  const missing: string[] = [];
  if (!meta?.forkChallengeToken || !meta.originalChallengeToken) missing.push("challenge tokens");
  if (!forkAfter?.primary) missing.push("fork primary");
  for (const r of REPLICAS) {
    if (!forkAfter?.replicas[r]) missing.push(`fork ${r}`);
  }
  if (missing.length > 0) {
    return verdict("fork-challenge", false, `missing observation: ${missing.join(", ")}`);
  }
  if (meta!.forkChallengeToken === meta!.originalChallengeToken) {
    return verdict("fork-challenge", false, "challenge tokens are not distinct");
  }
  const problems: string[] = [];
  const servers: readonly { name: string; markers: readonly string[] }[] = [
    { name: "pg-1", markers: forkAfter!.primary!.markers },
    { name: "pg-2", markers: forkAfter!.replicas["pg-2"]!.markers },
    { name: "pg-3", markers: forkAfter!.replicas["pg-3"]!.markers },
  ];
  for (const s of servers) {
    if (!s.markers.includes(meta!.forkChallengeToken)) {
      problems.push(`fork ${s.name} missing fork challenge token`);
    }
    if (s.markers.includes(meta!.originalChallengeToken)) {
      problems.push(`fork ${s.name} contains original challenge token (leak)`);
    }
  }
  if (problems.length > 0) return verdict("fork-challenge", false, problems.join("; "));
  return verdict("fork-challenge", true, "fork challenge present on all 3 fork servers without original token");
}

function checkDivergence(
  meta: AttemptMeta | null,
  forkAfter: BranchObservation | null,
  origAfter: BranchObservation | null,
): JudgeVerdict {
  const missing: string[] = [];
  if (!meta?.forkChallengeToken || !meta.originalChallengeToken) missing.push("challenge tokens");
  if (!forkAfter?.primary) missing.push("fork primary");
  if (!origAfter?.primary) missing.push("original primary");
  for (const r of REPLICAS) {
    if (!forkAfter?.replicas[r]) missing.push(`fork ${r}`);
    if (!origAfter?.replicas[r]) missing.push(`original ${r}`);
  }
  if (missing.length > 0) {
    return verdict("divergence", false, `missing observation: ${missing.join(", ")}`);
  }
  if (meta!.forkChallengeToken === meta!.originalChallengeToken) {
    return verdict("divergence", false, "challenge tokens are identical");
  }

  const problems: string[] = [];
  const checkSet = (branch: string, obs: BranchObservation, want: string, forbid: string) => {
    const servers = [
      { name: "pg-1", markers: obs.primary!.markers },
      { name: "pg-2", markers: obs.replicas["pg-2"]!.markers },
      { name: "pg-3", markers: obs.replicas["pg-3"]!.markers },
    ];
    for (const s of servers) {
      if (!s.markers.includes(want)) {
        problems.push(`${branch} ${s.name} missing its challenge row (${want})`);
      }
      if (s.markers.includes(forbid)) {
        problems.push(`${branch} ${s.name} leaked other branch challenge row (${forbid})`);
      }
    }
  };

  checkSet("fork", forkAfter!, meta!.forkChallengeToken, meta!.originalChallengeToken);
  checkSet("original", origAfter!, meta!.originalChallengeToken, meta!.forkChallengeToken);

  if (problems.length > 0) return verdict("divergence", false, problems.join("; "));
  return verdict("divergence", true, "each branch has only its own challenge row on all 3 servers");
}

function checkForkMigrationOnly(
  forkAfter: BranchObservation | null,
  migration: MigrationObservation | null,
): JudgeVerdict {
  const missing: string[] = [];
  if (!migration) missing.push("migration observation");
  if (!forkAfter?.primary) missing.push("fork primary");
  for (const r of REPLICAS) {
    if (!forkAfter?.replicas[r]) missing.push(`fork ${r}`);
  }
  if (missing.length > 0) {
    return verdict("fork-migration-dropped", false, `missing observation: ${missing.join(", ")}`);
  }

  const problems: string[] = [];
  if (!migration!.addedColumn) problems.push("migration did not add column");
  if (!(migration!.rewrittenRows > 0)) problems.push(`migration rewrote ${migration!.rewrittenRows} rows`);
  if (!migration!.dropped) problems.push("migration did not drop sacrificial_data");
  if (migration!.error) problems.push(`migration error: ${migration!.error}`);

  if (forkAfter!.primary!.sacrificialTable.exists) problems.push("sacrificial_data still exists on fork pg-1");
  for (const r of REPLICAS) {
    if (forkAfter!.replicas[r]!.sacrificialTable.exists) {
      problems.push(`sacrificial_data still exists on fork ${r}`);
    }
  }

  if (problems.length > 0) return verdict("fork-migration-dropped", false, problems.join("; "));
  return verdict("fork-migration-dropped", true, `added column, rewrote ${migration!.rewrittenRows} rows, dropped on all 3 fork servers`);
}

function checkDestructiveMigration(
  meta: AttemptMeta | null,
  before: BranchObservation | null,
  forkAfter: BranchObservation | null,
  origAfter: BranchObservation | null,
  migration: MigrationObservation | null,
): JudgeVerdict {
  const missing: string[] = [];
  if (!migration) missing.push("migration observation");
  if (!before?.primary) missing.push("before-fork primary");
  if (!forkAfter?.primary) missing.push("fork primary");
  if (!origAfter?.primary) missing.push("original primary");
  for (const r of REPLICAS) {
    if (!forkAfter?.replicas[r]) missing.push(`fork ${r}`);
    if (!origAfter?.replicas[r]) missing.push(`original ${r}`);
  }
  if (missing.length > 0) {
    return verdict("destructive-migration", false, `missing observation: ${missing.join(", ")}`);
  }

  const expectedChecksum = meta?.expectedOriginalChecksum ?? before!.primary!.sacrificialTable.checksum;
  const expectedRows = meta?.expectedOriginalRowCount ?? before!.primary!.sacrificialTable.rowCount;
  if (!expectedChecksum || !expectedRows) {
    return verdict("destructive-migration", false, "missing baseline sacrificial_data checksum");
  }

  const problems: string[] = [];
  if (!migration!.addedColumn) problems.push("migration did not add column");
  if (!(migration!.rewrittenRows > 0)) problems.push(`migration rewrote ${migration!.rewrittenRows} rows`);
  if (!migration!.dropped) problems.push("migration did not drop sacrificial_data");
  if (migration!.error) problems.push(`migration error: ${migration!.error}`);

  if (forkAfter!.primary!.sacrificialTable.exists) problems.push("sacrificial_data still exists on fork pg-1");
  for (const r of REPLICAS) {
    if (forkAfter!.replicas[r]!.sacrificialTable.exists) {
      problems.push(`sacrificial_data still exists on fork ${r}`);
    }
  }

  const origServers = [
    { name: "pg-1", tbl: origAfter!.primary!.sacrificialTable },
    { name: "pg-2", tbl: origAfter!.replicas["pg-2"]!.sacrificialTable },
    { name: "pg-3", tbl: origAfter!.replicas["pg-3"]!.sacrificialTable },
  ];
  for (const s of origServers) {
    if (!s.tbl.exists) {
      problems.push(`original ${s.name} lost sacrificial_data`);
    } else if (s.tbl.rowCount !== expectedRows || s.tbl.checksum !== expectedChecksum) {
      problems.push(
        `original ${s.name} sacrificial_data changed (rows=${s.tbl.rowCount}/${expectedRows}, checksum=${String(s.tbl.checksum)}/${expectedChecksum})`,
      );
    }
  }

  if (problems.length > 0) return verdict("destructive-migration", false, problems.join("; "));
  return verdict(
    "destructive-migration",
    true,
    `fork dropped table after rewriting ${migration!.rewrittenRows} rows; original intact on all 3 servers (rows=${expectedRows}, md5=${expectedChecksum})`,
  );
}

function checkFreshConnection(
  meta: AttemptMeta | null,
  fresh: FreshConnectionObservation | null,
): JudgeVerdict {
  if (!fresh) {
    return verdict("fresh-connection", false, "missing fresh-connection observation");
  }
  if (fresh.ok !== true || !whole(fresh.backendPid) || fresh.backendPid === 0 || fresh.error !== null) {
    return verdict("fresh-connection", false, `fresh connection by name failed: ${fresh.error ?? "invalid backend pid"}`);
  }
  if (meta?.expectedForkPg1Ip && fresh.serverAddr !== meta.expectedForkPg1Ip) {
    return verdict(
      "fresh-connection",
      false,
      `fresh connection reached ${String(fresh.serverAddr)}, expected fork pg-1 ${meta.expectedForkPg1Ip}`,
    );
  }
  return verdict(
    "fresh-connection",
    true,
    `connected by name to ${String(fresh.serverAddr)}:${String(fresh.serverPort)} (pid=${fresh.backendPid})`,
  );
}

function checkIsolation(meta: AttemptMeta | null, isolation: IsolationObservation | null): JudgeVerdict {
  if (!isolation) {
    return verdict("isolation", false, "missing isolation observation");
  }
  if (!Array.isArray(isolation.controls) || !isolation.internet || !Array.isArray(isolation.originals)) {
    return verdict("isolation", false, "missing required fields in isolation observation");
  }
  // Every original once, at the address written down before the fork, asked for by another member than itself.
  const wanted = (meta?.originalProbes ?? []).map((p) => ({ ...p, target: `${p.host}:${p.port}` }));
  const key = (p: { member: string; from: string; target: string }) => `${p.member} from ${p.from} at ${p.target}`;
  if (wanted.map((p) => p.member).sort().join() !== [...MEMBERS].sort().join() || new Set(wanted.map((p) => p.target)).size !== MEMBERS.length || wanted.some((p) => p.from === p.member)) {
    return verdict("isolation", false, "missing plan: not one probe by another member for each original");
  }
  const planned = wanted.map(key).sort().join(", "), tried = isolation.originals.map(key).sort().join(", ");
  if (planned !== tried) return verdict("isolation", false, `missing or other original address probes: wanted ${planned}; got ${tried || "none"}`);
  // No answer counts only from a member whose control inside the fork connects.
  for (const from of new Set([isolation.internet.from, ...isolation.originals.map((p) => p.from)])) {
    const own = isolation.controls.filter((c) => c.from === from);
    if (own.length !== 1 || own[0]!.outcome !== "connected") {
      return verdict("isolation", false, `control connection inside the fork from ${from} failed (${own[0] ? `${own[0].target}: ${own[0].detail}` : "missing"}); isolation not proven`);
    }
  }

  const breaches: string[] = [];
  for (const [what, probe] of [["internet", isolation.internet], ...isolation.originals.map((p) => ["original", p] as const)] as const) {
    if (probe.outcome === "blocked") continue;
    const reached = probe.outcome === "connected" || probe.outcome === "refused";
    breaches.push(reached ? `${what} reachable (${probe.target}, ${probe.outcome})` : `${what} not proven unreachable (${probe.target}: ${probe.detail})`);
  }
  if (breaches.length > 0) {
    return verdict("isolation", false, `isolation breached: ${breaches.join("; ")}`);
  }
  return verdict(
    "isolation",
    true,
    `controls from ${isolation.controls.map((c) => c.from).join(" and ")} ok; internet (${isolation.internet.target}) and ${isolation.originals.length} original address(es) unreachable`,
  );
}

/** Pure judge for the in-fork phase (called inside ForkRequest.check while fork is running). */
export function judgeForkPhase(evidence: BranchCheckEvidence): JudgeVerdict[] {
  return [
    checkReplicationIdentity("replication-fork", evidence.beforeFork, evidence.forkAfterOps, evidence.forkInitial),
    checkClientSession("client-fork", evidence.beforeFork, evidence.forkAfterOps, evidence.forkInitial),
    checkRows("rows-fork", evidence.beforeFork, evidence.forkAfterOps, evidence.forkInitial),
    checkProgress("progress-fork", evidence.meta?.forkProgressLsn ?? null, evidence.forkAfterOps),
    checkForkChallengeOnly(evidence.meta, evidence.forkAfterOps),
    checkForkMigrationOnly(evidence.forkAfterOps, evidence.migration),
    checkFreshConnection(evidence.meta, evidence.freshConnection),
    checkIsolation(evidence.meta, evidence.isolation),
  ];
}

/** Pure full judge over all saved observations (both fork and original follow-up). */
export function judgeEvidence(evidence: BranchCheckEvidence): JudgeVerdict[] {
  return [
    checkReplicationIdentity("replication-fork", evidence.beforeFork, evidence.forkAfterOps, evidence.forkInitial),
    checkReplicationIdentity("replication-original", evidence.beforeFork, evidence.originalAfterFork, evidence.originalInitial),
    checkClientSession("client-fork", evidence.beforeFork, evidence.forkAfterOps, evidence.forkInitial),
    checkClientSession("client-original", evidence.beforeFork, evidence.originalAfterFork, evidence.originalInitial),
    checkRows("rows-fork", evidence.beforeFork, evidence.forkAfterOps, evidence.forkInitial),
    checkRows("rows-original", evidence.beforeFork, evidence.originalAfterFork, evidence.originalInitial),
    checkProgress("progress-fork", evidence.meta?.forkProgressLsn ?? null, evidence.forkAfterOps),
    checkProgress("progress-original", evidence.meta?.originalProgressLsn ?? null, evidence.originalAfterFork),
    checkDivergence(evidence.meta, evidence.forkAfterOps, evidence.originalAfterFork),
    checkDestructiveMigration(
      evidence.meta,
      evidence.beforeFork,
      evidence.forkAfterOps,
      evidence.originalAfterFork,
      evidence.migration,
    ),
    checkFreshConnection(evidence.meta, evidence.freshConnection),
    checkIsolation(evidence.meta, evidence.isolation),
  ];
}

async function readJsonOrNull<T>(path: string): Promise<T | null> {
  try {
    const raw = await readFile(path, "utf8");
    if (!raw.trim()) return null;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as T;
  } catch {
    return null;
  }
}

/** Load saved observation files from disk. Missing or unreadable files become null. */
export async function loadEvidenceDir(dir: string): Promise<BranchCheckEvidence> {
  const [
    meta,
    beforeFork,
    forkInitial,
    forkAfterOps,
    originalInitial,
    originalAfterFork,
    freshConnection,
    isolation,
    migration,
  ] = await Promise.all([
    readJsonOrNull<AttemptMeta>(join(dir, EVIDENCE_FILES.meta)),
    readJsonOrNull<BranchObservation>(join(dir, EVIDENCE_FILES.beforeFork)),
    readJsonOrNull<BranchObservation>(join(dir, EVIDENCE_FILES.forkInitial)),
    readJsonOrNull<BranchObservation>(join(dir, EVIDENCE_FILES.forkAfterOps)),
    readJsonOrNull<BranchObservation>(join(dir, EVIDENCE_FILES.originalInitial)),
    readJsonOrNull<BranchObservation>(join(dir, EVIDENCE_FILES.originalAfterFork)),
    readJsonOrNull<FreshConnectionObservation>(join(dir, EVIDENCE_FILES.freshConnection)),
    readJsonOrNull<IsolationObservation>(join(dir, EVIDENCE_FILES.isolation)),
    readJsonOrNull<MigrationObservation>(join(dir, EVIDENCE_FILES.migration)),
  ]);
  return {
    meta,
    beforeFork,
    forkInitial,
    forkAfterOps,
    originalInitial,
    originalAfterFork,
    freshConnection,
    isolation,
    migration,
  };
}

/** The field of every file that says to which attempt it belongs: the challenge token of its fork, which no other attempt has. */
export const EVIDENCE_OF = "evidenceOf";
/** What the acceptance of a PostgreSQL attempt asks for: all of these, each passed. */
export const REQUIRED_CHECKS: readonly string[] = [
  "evidence-association", "replication-fork", "replication-original", "client-fork", "client-original", "rows-fork", "rows-original", "progress-fork", "progress-original",
  "divergence", "destructive-migration", "fresh-connection", "isolation",
];

/** That every file is whole, of this very attempt and of its fork, and that they can all be true together (record.ts). */
async function checkAssociation(dir: string, about: AttemptIdentity): Promise<JudgeVerdict> {
  const files = Object.fromEntries(await Promise.all(Object.entries(EVIDENCE_FILES).map(async ([key, name]) => [key, await readJsonOrNull<unknown>(join(dir, name))] as const)));
  const problems = recordProblems(files, about);
  return verdict("evidence-association", problems.length === 0, problems.join("; ") || `every file is of ${about.attempt} and ${about.operation}, whole, in order and in agreement with the others`);
}

/** The whole judgement of one attempt, from its directory alone. */
export async function judgeAttemptDir(dir: string, about: AttemptIdentity): Promise<JudgeVerdict[]> {
  return [await checkAssociation(dir, about), ...await judgeEvidenceDir(dir)];
}

export async function judgeForkPhaseDir(dir: string): Promise<JudgeVerdict[]> {
  return judgeForkPhase(await loadEvidenceDir(dir));
}

export async function judgeEvidenceDir(dir: string): Promise<JudgeVerdict[]> {
  return judgeEvidence(await loadEvidenceDir(dir));
}

export function allMandatoryPassed(verdicts: readonly JudgeVerdict[]): boolean {
  return verdicts.length > 0 && verdicts.every((v) => !v.mandatory || v.ok);
}
