/**
 * Branch observations (plain JSON) and live check probes for PostgreSQL 17.
 */
import {
  IDLE_APP,
  REPLICAS,
  WRITER_APP,
  assertExecOk,
  compareLsn,
  memberExecOptions,
  pgBin,
  resolveDatabase,
  resolveMemberPaths,
  resolvePort,
  resolveSuperuser,
  shellQuote,
  type BranchObservation,
  type ClientObservation,
  type FreshConnectionObservation,
  type IsolationObservation,
  type MemberExec,
  type MemberName,
  type MigrationObservation,
  type OriginalProbe,
  type PgClusterSpec,
  type PrimaryObservation,
  type ProbeResult,
  type ReplicaName,
  type ReplicaObservation,
  type ServerName,
  type TableChecksum,
  probeAnswer,
} from "./types.ts";

const WORKLOAD_STATS_SQL = `
  SELECT json_build_object(
    'count', count(*)::bigint,
    'first', coalesce(min(seq), 0)::bigint,
    'last', coalesce(max(seq), 0)::bigint,
    'gaps', (CASE WHEN count(*) = 0 THEN 0 ELSE (max(seq) - min(seq) + 1) - count(DISTINCT seq) END)::bigint,
    'repeats', (count(*) - count(DISTINCT seq))::bigint,
    'wrongValues', count(*) FILTER (WHERE payload IS DISTINCT FROM ('row-' || seq || '-' || md5('parallax-v1:' || seq::text)))::bigint
  ) FROM workload_rows
`;

const PRIMARY_CORE_SQL = `
SELECT json_build_object(
  'systemIdentifier', (SELECT system_identifier::text FROM pg_control_system()),
  'timeline', (SELECT timeline_id FROM pg_control_checkpoint()),
  'replication', coalesce((
    SELECT json_agg(json_build_object(
      'pid', pid,
      'applicationName', application_name,
      'clientAddr', host(client_addr),
      'clientPort', client_port,
      'backendStart', to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'state', state,
      'sentLsn', sent_lsn::text,
      'replayLsn', replay_lsn::text
    ) ORDER BY application_name, pid)
    FROM pg_stat_replication
  ), '[]'::json),
  'clientSessions', coalesce((
    SELECT json_agg(json_build_object(
      'pid', pid,
      'applicationName', application_name,
      'clientAddr', host(client_addr),
      'clientPort', client_port,
      'backendStart', to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'state', state
    ) ORDER BY application_name, pid)
    FROM pg_stat_activity
    WHERE application_name IN ('${WRITER_APP}', '${IDLE_APP}')
  ), '[]'::json),
  'workload', (${WORKLOAD_STATS_SQL}),
  'markers', coalesce((SELECT json_agg(token ORDER BY id) FROM branch_markers), '[]'::json)
)::text;
`;

const REPLICA_CORE_SQL = `
SELECT json_build_object(
  'inRecovery', pg_is_in_recovery(),
  'walReceiver', (
    SELECT json_build_object(
      'pid', pid,
      'status', status,
      'senderHost', sender_host
    )
    FROM pg_stat_wal_receiver
    LIMIT 1
  ),
  'lastReplayLsn', pg_last_wal_replay_lsn()::text,
  'workload', (${WORKLOAD_STATS_SQL}),
  'markers', coalesce((SELECT json_agg(token ORDER BY id) FROM branch_markers), '[]'::json)
)::text;
`;

async function queryLocalSql(
  exec: MemberExec,
  spec: PgClusterSpec,
  server: ServerName,
  sql: string,
): Promise<string> {
  const paths = resolveMemberPaths(spec, server);
  const res = assertExecOk(
    await exec(
      server,
      [
        pgBin(spec, "psql"),
        "-h", paths.socketDir,
        "-p", String(resolvePort(spec)),
        "-U", resolveSuperuser(spec),
        "-d", resolveDatabase(spec),
        "-X", "-At", "-v", "ON_ERROR_STOP=1",
      ],
      memberExecOptions(spec, { input: `${sql}\n` }),
    ),
    `local SQL query on ${server}`,
  );
  return res.stdout.trim();
}

async function observeSacrificialTable(
  exec: MemberExec,
  spec: PgClusterSpec,
  server: ServerName,
): Promise<TableChecksum> {
  const reg = await queryLocalSql(
    exec,
    spec,
    server,
    "SELECT CASE WHEN to_regclass('public.sacrificial_data') IS NULL THEN '0' ELSE '1' END;",
  );
  if (reg !== "1") {
    return { exists: false, rowCount: 0, checksum: null };
  }
  const raw = await queryLocalSql(
    exec,
    spec,
    server,
    "SELECT json_build_object('exists', true, 'rowCount', count(*)::bigint, 'checksum', md5(coalesce(string_agg(id::text || ':' || label || ':' || amount::text, '|' ORDER BY id), '')))::text FROM sacrificial_data;",
  );
  return JSON.parse(raw) as TableChecksum;
}

async function observePrimary(exec: MemberExec, spec: PgClusterSpec): Promise<PrimaryObservation> {
  // The position in the log is asked for by a statement of its own, after the rest: so nothing that this look saw sent or replayed can lie beyond it.
  const [coreRaw, sacrificialTable] = await Promise.all([
    queryLocalSql(exec, spec, "pg-1", `${PRIMARY_CORE_SQL}\nSELECT pg_current_wal_lsn()::text;`),
    observeSacrificialTable(exec, spec, "pg-1"),
  ]);
  const [json = "", currentLsn = ""] = coreRaw.split("\n").map((line) => line.trim()).filter(Boolean);
  if (compareLsn(currentLsn, "0/0") === null) throw new Error(`pg-1 gave no position in its log: ${coreRaw.slice(-80)}`);
  const core = JSON.parse(json) as Omit<PrimaryObservation, "sacrificialTable" | "currentLsn">;
  return { ...core, currentLsn, sacrificialTable };
}

async function observeReplica(
  exec: MemberExec,
  spec: PgClusterSpec,
  replica: ReplicaName,
): Promise<ReplicaObservation> {
  const [coreRaw, sacrificialTable] = await Promise.all([
    queryLocalSql(exec, spec, replica, REPLICA_CORE_SQL),
    observeSacrificialTable(exec, spec, replica),
  ]);
  const core = JSON.parse(coreRaw) as Omit<ReplicaObservation, "member" | "sacrificialTable">;
  return { member: replica, ...core, sacrificialTable };
}

async function observeClient(exec: MemberExec, spec: PgClusterSpec): Promise<ClientObservation> {
  const wdir = resolveMemberPaths(spec, "client").workloadDir;
  const script = [
    "set -u",
    "read_proc() {",
    '  local pidfile="$1"',
    '  local pid="" alive="0" start=""',
    '  if [ -f "$pidfile" ]; then',
    '    pid=$(tr -dc "0-9" < "$pidfile" 2>/dev/null || true)',
    '    if [ -n "$pid" ] && [ -r "/proc/$pid/stat" ]; then',
    '      alive="1"',
    '      start=$(sed "s/.*) //" "/proc/$pid/stat" 2>/dev/null | awk "{print \\$20}" || true)',
    "    fi",
    "  fi",
    '  printf "%s\\t%s\\t%s" "$pid" "$alive" "$start"',
    "}",
    `w_info=$(read_proc ${shellQuote(`${wdir}/writer.pid`)})`,
    `i_info=$(read_proc ${shellQuote(`${wdir}/idle.pid`)})`,
    // One pass over the log, whose last line may still be cut.
    `w_log=$(grep -E '^[0-9]+\\|[0-9]+$' ${shellQuote(`${wdir}/writer.log`)} 2>/dev/null | awk -F'|' '{ if (NR > 1 && ($1 != last + 1 || $2 != pid)) breaks++; last = $1; pid = $2 } END { print NR; print (NR ? last "|" pid : ""); print breaks + 0 }')`,
    `i_last=$(grep -E '^[0-9]+$' ${shellQuote(`${wdir}/idle.log`)} 2>/dev/null | tail -n 1 || true)`,
    'printf "%s\\n%s\\n%s\\n%s\\n" "$w_info" "$i_info" "$w_log" "$i_last"',
  ].join("\n");

  const res = assertExecOk(
    await exec("client", ["bash", "-c", script], memberExecOptions(spec)),
    "observe client workload processes",
  );
  const lines = res.stdout.split("\n");
  const [wPidStr = "", wAliveStr = "0", wStart = ""] = (lines[0] ?? "").split("\t");
  const [iPidStr = "", iAliveStr = "0", iStart = ""] = (lines[1] ?? "").split("\t");
  const wLines = Number(lines[2] ?? "0");
  const wLast = (lines[3] ?? "").trim();
  const wBreaks = Number(lines[4] || "NaN");
  const iLast = (lines[5] ?? "").trim();

  let lastAckSeq: number | null = null;
  let lastAckBackendPid: number | null = null;
  if (wLast.includes("|")) {
    const [seqStr, bpidStr] = wLast.split("|");
    const seq = Number(seqStr);
    const bpid = Number(bpidStr);
    if (Number.isFinite(seq)) lastAckSeq = seq;
    if (Number.isFinite(bpid)) lastAckBackendPid = bpid;
  }
  const idleBpid = iLast ? Number(iLast) : null;

  return {
    writer: {
      pid: wPidStr ? Number(wPidStr) : null,
      alive: wAliveStr === "1",
      startTime: wStart || null,
      lastAckSeq,
      lastAckBackendPid,
      logLines: Number.isFinite(wLines) ? wLines : 0,
      logBreaks: Number.isInteger(wBreaks) ? wBreaks : -1,
    },
    idle: {
      pid: iPidStr ? Number(iPidStr) : null,
      alive: iAliveStr === "1",
      startTime: iStart || null,
      lastBackendPid: idleBpid !== null && Number.isFinite(idleBpid) ? idleBpid : null,
    },
  };
}

/** Read the full branch state as plain JSON. Per-member failures are recorded in `errors` and leave that member null. */
export async function observeBranch(
  exec: MemberExec,
  spec: PgClusterSpec,
  branch: string,
): Promise<BranchObservation> {
  const errors: string[] = [];
  let primary: PrimaryObservation | null = null;
  const replicas: Record<ReplicaName, ReplicaObservation | null> = { "pg-2": null, "pg-3": null };
  let client: ClientObservation | null = null;

  // The client first: what it has acknowledged must then be in the database read after it. Then the replicas, and the primary last: what a replica has
  // replayed came from the primary, so the primary, read after it, has at least as many rows and is at least as far in its log.
  await observeClient(exec, spec).then(
    (obs) => { client = obs; },
    (err: unknown) => { errors.push(`client: ${err instanceof Error ? err.message : String(err)}`); },
  );
  await Promise.all(REPLICAS.map((r) =>
    observeReplica(exec, spec, r).then(
      (obs) => { replicas[r] = obs; },
      (err: unknown) => { errors.push(`${r}: ${err instanceof Error ? err.message : String(err)}`); },
    ),
  ));
  await observePrimary(exec, spec).then(
    (obs) => { primary = obs; },
    (err: unknown) => { errors.push(`pg-1: ${err instanceof Error ? err.message : String(err)}`); },
  );

  return {
    version: 1,
    capturedAt: new Date().toISOString(),
    branch,
    primary,
    replicas,
    client,
    errors,
  };
}

/** Insert a progress or challenge marker into branch_markers on pg-1 and return the WAL LSN after commit. */
export async function writeBranchMarker(
  exec: MemberExec,
  spec: PgClusterSpec,
  kind: "progress" | "challenge",
  branch: string,
  token: string,
): Promise<string> {
  const safeKind = kind.replaceAll("'", "''");
  const safeBranch = branch.replaceAll("'", "''");
  const safeToken = token.replaceAll("'", "''");
  const sql = [
    `INSERT INTO branch_markers (kind, branch, token) VALUES ('${safeKind}', '${safeBranch}', '${safeToken}');`,
    "SELECT pg_current_wal_lsn()::text;",
  ].join("\n");
  const out = await queryLocalSql(exec, spec, "pg-1", sql);
  const lines = out.split("\n").map((s) => s.trim()).filter(Boolean);
  const lsn = lines[lines.length - 1] ?? "";
  if (!lsn || compareLsn(lsn, "0/0") === null) {
    throw new Error(`writeBranchMarker returned invalid LSN: ${out}`);
  }
  return lsn;
}

/** Wait until both pg-2 and pg-3 have replayed at least targetLsn, and pg-1 has heard of it: that comes later, and both are judged. */
export async function waitForReplicaReplay(
  exec: MemberExec,
  spec: PgClusterSpec,
  targetLsn: string,
  timeoutMs = 10_000,
): Promise<{ readonly reached: boolean; readonly replayByReplica: Readonly<Record<ReplicaName, string | null>> }> {
  const deadline = performance.now() + timeoutMs;
  const replayByReplica: Record<ReplicaName, string | null> = { "pg-2": null, "pg-3": null };

  while (performance.now() < deadline) {
    await Promise.all(
      REPLICAS.map(async (r) => {
        try {
          const lsn = await queryLocalSql(exec, spec, r, "SELECT coalesce(pg_last_wal_replay_lsn()::text, '');");
          replayByReplica[r] = lsn || null;
        } catch {
          replayByReplica[r] = null;
        }
      }),
    );
    const heard = new Map<string, string>();
    try {
      const rows = await queryLocalSql(exec, spec, "pg-1", "SELECT application_name || ' ' || coalesce(replay_lsn::text, '') FROM pg_stat_replication;");
      for (const row of rows.split("\n")) heard.set(row.split(" ")[0]!, row.split(" ")[1] ?? "");
    } catch { /* asked again */ }
    const allReached = REPLICAS.every((r) => [replayByReplica[r], heard.get(r)].every((lsn) => (compareLsn(lsn ?? "", targetLsn) ?? -1) >= 0));
    if (allReached) return { reached: true, replayByReplica };
    await new Promise((res) => setTimeout(res, 100));
  }
  return { reached: false, replayByReplica };
}

/** Run the destructive migration in the fork ONLY: add column, rewrite rows, then DROP TABLE sacrificial_data. */
export async function runDestructiveMigration(
  exec: MemberExec,
  spec: PgClusterSpec,
): Promise<MigrationObservation> {
  let addedColumn = false;
  let rewrittenRows = 0;
  let dropped = false;
  let dropLsn: string | null = null;

  try {
    await queryLocalSql(
      exec,
      spec,
      "pg-1",
      "ALTER TABLE sacrificial_data ADD COLUMN migrated_note text NOT NULL DEFAULT 'fork-migrated';",
    );
    addedColumn = true;

    const countOut = await queryLocalSql(
      exec,
      spec,
      "pg-1",
      "WITH u AS (UPDATE sacrificial_data SET amount = amount + 1000, migrated_note = 'rewritten-' || id RETURNING 1) SELECT count(*)::bigint FROM u;",
    );
    rewrittenRows = Number(countOut.trim());

    const lsnOut = await queryLocalSql(
      exec,
      spec,
      "pg-1",
      "DROP TABLE sacrificial_data;\nSELECT pg_current_wal_lsn()::text;",
    );
    const lines = lsnOut.split("\n").map((s) => s.trim()).filter(Boolean);
    dropLsn = lines[lines.length - 1] ?? null;
    dropped = true;

    return { addedColumn, rewrittenRows, dropped, dropLsn, error: null };
  } catch (err: unknown) {
    return {
      addedColumn,
      rewrittenRows,
      dropped,
      dropLsn,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Open a brand-new psql connection from `client` to `pg-1` BY NAME. */
export async function probeFreshConnection(
  exec: MemberExec,
  spec: PgClusterSpec,
): Promise<FreshConnectionObservation> {
  const paths = resolveMemberPaths(spec, "client");
  const env: Record<string, string> = { PGPASSFILE: paths.pgpass, PGAPPNAME: "parallax-fresh-probe" };
  const pg1Addr = spec.resolveHosts?.["pg-1"];
  if (pg1Addr) env.PGHOSTADDR = pg1Addr;

  const res = await exec(
    "client",
    [
      pgBin(spec, "psql"),
      "-h", "pg-1",
      "-p", String(resolvePort(spec)),
      "-U", resolveSuperuser(spec),
      "-d", resolveDatabase(spec),
      "-X", "-At", "-F", "|",
      "-v", "ON_ERROR_STOP=1",
      "-c", "SELECT coalesce(host(inet_server_addr()), ''), coalesce(inet_server_port()::text, ''), pg_backend_pid()::text;",
    ],
    memberExecOptions(spec, { env }),
  );
  if (res.code !== 0) {
    return {
      ok: false,
      serverAddr: null,
      serverPort: null,
      backendPid: null,
      error: res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`,
    };
  }
  const [addr = "", portStr = "", pidStr = ""] = res.stdout.trim().split("|");
  const serverPort = portStr ? Number(portStr) : null;
  const backendPid = pidStr ? Number(pidStr) : null;
  return {
    ok: backendPid !== null && Number.isInteger(backendPid) && backendPid > 0,
    serverAddr: addr || null,
    serverPort: serverPort !== null && Number.isInteger(serverPort) ? serverPort : null,
    backendPid: backendPid !== null && Number.isInteger(backendPid) ? backendPid : null,
    error: null,
  };
}

export interface TcpTarget {
  readonly host: string;
  readonly port: number;
}

/** An address outside that answers everybody who can reach it. */
export const INTERNET: TcpTarget = { host: "1.1.1.1", port: 443 };

export interface IsolationTargets {
  readonly control: TcpTarget;
  readonly internet?: TcpTarget;
  readonly originals: readonly OriginalProbe[];
  readonly timeoutSec?: number;
}

async function probeTcp(exec: MemberExec, spec: PgClusterSpec, from: MemberName, target: TcpTarget, timeoutSec: number): Promise<ProbeResult> {
  const label = `${target.host}:${target.port}`;
  if (!/^[A-Za-z0-9.-]+$/.test(target.host) || !Number.isInteger(target.port) || target.port < 1 || target.port > 65535) {
    return { from, target: label, outcome: "error", detail: `invalid target ${label}`, code: 2, stderr: `invalid target ${label}` };
  }
  const script = `timeout ${timeoutSec} bash -c 'exec 3<>/dev/tcp/${target.host}/${target.port}'`;
  const res = await exec(from, ["bash", "-c", script], memberExecOptions(spec));
  // Kept as it ended, so that whoever judges later can see that the outcome is the one this ending means.
  const code = Number.isInteger(res.code) && res.code >= 0 && res.code <= 255 ? res.code : 255, stderr = code === 0 ? "" : res.stderr.trim().split("\n")[0]!.trim();
  return { from, target: label, ...probeAnswer(code, stderr), code, stderr };
}

/** Tries, from members of the fork, what must not be reached, and from each of them the control, which must. */
export async function probeIsolation(
  exec: MemberExec,
  spec: PgClusterSpec,
  targets: IsolationTargets,
): Promise<IsolationObservation> {
  const timeoutSec = targets.timeoutSec ?? 2;
  const internetTarget = targets.internet ?? INTERNET;

  const askers = [...new Set<MemberName>(["client", ...targets.originals.map((t) => t.from)])];
  const [controls, internet, originals] = await Promise.all([
    Promise.all(askers.map((from) => probeTcp(exec, spec, from, targets.control, timeoutSec))),
    probeTcp(exec, spec, "client", internetTarget, timeoutSec),
    Promise.all(targets.originals.map(async (t) => ({ ...(await probeTcp(exec, spec, t.from, t, timeoutSec)), member: t.member }))),
  ]);

  return { controls, internet, originals };
}
