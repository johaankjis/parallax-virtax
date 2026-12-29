/**
 * Repeatable set-up of the four-machine PostgreSQL 17 topology:
 * pg-1 primary, pg-2 and pg-3 streaming replicas, and client credentials.
 *
 * Auth choice: per-run random scram-sha-256 password (24 random bytes, base64url).
 * Why: enforces real TCP auth across both originals' and forks' private ranges,
 * keeps secrets off argv/logs/evidence (passed only via stdin to initdb/psql and
 * stored in mode 0600 .pgpass files inside each member's private directory so forks
 * inherit them), while local Unix sockets in a 0700 dir use trust for observation.
 * All PostgreSQL timeouts remain strictly at their defaults.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import {
  MEMBERS,
  REPLICAS,
  SERVERS,
  assertExecOk,
  memberExecOptions,
  pgBin,
  resolveDatabase,
  resolveMemberPaths,
  resolvePort,
  resolveReplicationUser,
  resolveSuperuser,
  shellQuote,
  type MemberExec,
  type PgClusterSpec,
  type ReplicaName,
} from "./types.ts";

export interface SetupOptions {
  /** Timeout waiting for both replicas to stream (ms). Default 30000. */
  readonly streamingTimeoutMs?: number;
  /** Number of rows seeded in sacrificial_data. Default 50. */
  readonly sacrificialRows?: number;
}

export interface SetupResult {
  readonly authMethod: "scram-sha-256";
  readonly systemIdentifier: string;
  readonly sacrificialChecksum: string;
  readonly sacrificialRowCount: number;
}

export const SACRIFICIAL_DEFAULT_ROWS = 50;

function slotName(replica: ReplicaName): string {
  return `slot_${replica.replaceAll("-", "_")}`;
}

async function prepareMemberDir(exec: MemberExec, spec: PgClusterSpec, member: typeof MEMBERS[number]): Promise<void> {
  const paths = resolveMemberPaths(spec, member);
  if (spec.osUser !== undefined) {
    const script = [
      "set -eu",
      `mkdir -p ${shellQuote(paths.workDir)}`,
      `chown -R ${shellQuote(spec.osUser)}:${shellQuote(spec.osUser)} ${shellQuote(paths.workDir)}`,
      `chmod 0700 ${shellQuote(paths.workDir)}`,
    ].join("\n");
    assertExecOk(
      await exec(member, ["bash", "-c", script], memberExecOptions(spec, { asRoot: true })),
      `prepare directory on ${member}`,
    );
  } else {
    const script = `set -eu; mkdir -p ${shellQuote(paths.workDir)}; chmod 0700 ${shellQuote(paths.workDir)}`;
    assertExecOk(
      await exec(member, ["bash", "-c", script], memberExecOptions(spec)),
      `prepare directory on ${member}`,
    );
  }
}

async function stopExistingMember(exec: MemberExec, spec: PgClusterSpec, member: typeof MEMBERS[number]): Promise<void> {
  const paths = resolveMemberPaths(spec, member);
  const pgCtl = pgBin(spec, "pg_ctl");
  if (member === "client") {
    const script = [
      "set -u",
      `for f in ${shellQuote(`${paths.workloadDir}/writer.pid`)} ${shellQuote(`${paths.workloadDir}/idle.pid`)}; do`,
      '  if [ -f "$f" ]; then',
      '    p=$(cat "$f" 2>/dev/null || true)',
      '    if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then kill -TERM "$p" 2>/dev/null || true; fi',
      '    rm -f "$f"',
      "  fi",
      "done",
    ].join("\n");
    await exec(member, ["bash", "-c", script], memberExecOptions(spec));
    return;
  }

  const script = [
    "set -u",
    `if [ -f ${shellQuote(`${paths.dataDir}/postmaster.pid`)} ]; then`,
    `  ${shellQuote(pgCtl)} -D ${shellQuote(paths.dataDir)} stop -m immediate >/dev/null 2>&1 || true`,
    "fi",
  ].join("\n");
  await exec(member, ["bash", "-c", script], memberExecOptions(spec));
}

async function writePgPass(
  exec: MemberExec,
  spec: PgClusterSpec,
  member: typeof MEMBERS[number],
  password: string,
): Promise<void> {
  const paths = resolveMemberPaths(spec, member);
  const su = resolveSuperuser(spec);
  const repl = resolveReplicationUser(spec);
  const content = `*:*:*:${su}:${password}\n*:*:*:${repl}:${password}\n`;
  const script = [
    "set -eu",
    `umask 077`,
    `cat > ${shellQuote(paths.pgpass)}`,
    `chmod 0600 ${shellQuote(paths.pgpass)}`,
  ].join("\n");
  assertExecOk(
    await exec(member, ["bash", "-c", script], memberExecOptions(spec, { input: content })),
    `write .pgpass on ${member}`,
  );
}

function buildHba(spec: PgClusterSpec): string {
  const repl = resolveReplicationUser(spec);
  const lines = [
    "# Managed by parallax demo/postgres/setup.ts",
    "local   all             all                                     trust",
  ];
  for (const cidr of spec.allowedCidrs) {
    lines.push(`host    all             all             ${cidr.padEnd(23)} scram-sha-256`);
    lines.push(`host    replication     ${repl.padEnd(15)} ${cidr.padEnd(23)} scram-sha-256`);
  }
  return `${lines.join("\n")}\n`;
}

function buildPrimaryConf(spec: PgClusterSpec): string {
  const paths = resolveMemberPaths(spec, "pg-1");
  const port = resolvePort(spec);
  const listen = spec.listenAddresses?.["pg-1"] ?? "*";
  const lines = [
    "",
    "# Managed by parallax demo/postgres/setup.ts",
    `listen_addresses = '${listen}'`,
    `port = ${port}`,
    `unix_socket_directories = '${paths.socketDir}'`,
    "wal_level = replica",
    "hot_standby = on",
    "max_wal_senders = 10",
    "max_replication_slots = 10",
    "password_encryption = scram-sha-256",
  ];
  if (spec.libDir) {
    lines.push(`dynamic_library_path = '${spec.libDir}:$libdir'`);
  }
  if (spec.extraConf) {
    lines.push(...spec.extraConf);
  }
  return `${lines.join("\n")}\n`;
}

/** What PostgreSQL itself would store. The password is never in a statement: a failed one is written to the server's log. */
function scramVerifier(password: string): string {
  const salt = randomBytes(16), rounds = 4096, salted = pbkdf2Sync(password, salt, rounds, 32, "sha256");
  const mac = (text: string) => createHmac("sha256", salted).update(text).digest();
  return `SCRAM-SHA-256$${rounds}:${salt.toString("base64")}$${createHash("sha256").update(mac("Client Key")).digest("base64")}:${mac("Server Key").toString("base64")}`;
}

export const replicationRole = (role: string, password: string): string[] => [
  "SET log_min_error_statement = panic; SET log_statement = 'none'; SET log_min_duration_statement = -1;",
  `CREATE ROLE ${role} WITH LOGIN REPLICATION PASSWORD '${scramVerifier(password)}';`,
];

async function setupPrimary(
  exec: MemberExec,
  spec: PgClusterSpec,
  password: string,
  sacrificialRows: number,
): Promise<{ systemIdentifier: string; sacrificialChecksum: string; sacrificialRowCount: number }> {
  const paths = resolveMemberPaths(spec, "pg-1");
  const initdb = pgBin(spec, "initdb");
  const pgCtl = pgBin(spec, "pg_ctl");
  const psql = pgBin(spec, "psql");
  const port = resolvePort(spec);
  const su = resolveSuperuser(spec);
  const repl = resolveReplicationUser(spec);
  const db = resolveDatabase(spec);

  const pwFile = `${paths.workDir}/.initpw`;
  const shareFlag = spec.shareDir ? `-L ${shellQuote(spec.shareDir)}` : "";
  const initScript = [
    "set -eu",
    `rm -rf ${shellQuote(paths.dataDir)} ${shellQuote(paths.socketDir)} ${shellQuote(pwFile)}`,
    `mkdir -p ${shellQuote(paths.socketDir)}`,
    `chmod 0700 ${shellQuote(paths.socketDir)}`,
    "umask 077",
    `cat > ${shellQuote(pwFile)}`,
    `trap 'rm -f ${shellQuote(pwFile)}' EXIT`,
    `${shellQuote(initdb)} -D ${shellQuote(paths.dataDir)} ${shareFlag} --locale=C -E UTF8 -U ${shellQuote(su)} -A scram-sha-256 --pwfile=${shellQuote(pwFile)} --no-instructions ${(spec.initSettings ?? []).map((s) => `-c ${shellQuote(s)}`).join(" ")} >/dev/null`,
  ].join("\n");
  assertExecOk(
    await exec("pg-1", ["bash", "-c", initScript], memberExecOptions(spec, { input: `${password}\n` })),
    "initdb on pg-1",
  );

  assertExecOk(
    await exec(
      "pg-1",
      ["bash", "-c", `set -eu; cat > ${shellQuote(`${paths.dataDir}/pg_hba.conf`)}`],
      memberExecOptions(spec, { input: buildHba(spec) }),
    ),
    "write pg_hba.conf on pg-1",
  );

  assertExecOk(
    await exec(
      "pg-1",
      ["bash", "-c", `set -eu; cat >> ${shellQuote(`${paths.dataDir}/postgresql.conf`)}`],
      memberExecOptions(spec, { input: buildPrimaryConf(spec) }),
    ),
    "write postgresql.conf on pg-1",
  );

  assertExecOk(
    await exec(
      "pg-1",
      [pgCtl, "-D", paths.dataDir, "-l", paths.pgLog, "-w", "start"],
      memberExecOptions(spec),
    ),
    "start primary pg-1",
  );

  const bootstrapSql = [
    ...replicationRole(repl, password),
    `SELECT pg_create_physical_replication_slot('${slotName("pg-2")}', true);`,
    `SELECT pg_create_physical_replication_slot('${slotName("pg-3")}', true);`,
    `CREATE DATABASE ${db};`,
  ].join("\n");
  assertExecOk(
    await exec(
      "pg-1",
      [psql, "-h", paths.socketDir, "-p", String(port), "-U", su, "-d", "postgres", "-X", "-v", "ON_ERROR_STOP=1"],
      memberExecOptions(spec, { input: `${bootstrapSql}\n` }),
    ),
    "bootstrap roles, slots and database on pg-1",
  );

  const schemaSql = [
    "CREATE TABLE workload_counter (",
    "  id integer PRIMARY KEY CHECK (id = 1),",
    "  last_seq bigint NOT NULL",
    ");",
    "INSERT INTO workload_counter (id, last_seq) VALUES (1, 0);",
    "CREATE TABLE workload_rows (",
    "  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,",
    "  seq bigint NOT NULL,",
    "  payload text NOT NULL,",
    "  backend_pid integer NOT NULL DEFAULT pg_backend_pid(),",
    "  written_at timestamptz NOT NULL DEFAULT clock_timestamp()",
    ");",
    "CREATE INDEX workload_rows_seq_idx ON workload_rows (seq);",
    "CREATE TABLE branch_markers (",
    "  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,",
    "  kind text NOT NULL,",
    "  branch text NOT NULL,",
    "  token text NOT NULL UNIQUE,",
    "  created_at timestamptz NOT NULL DEFAULT clock_timestamp()",
    ");",
    "CREATE TABLE sacrificial_data (",
    "  id integer PRIMARY KEY,",
    "  label text NOT NULL,",
    "  amount integer NOT NULL",
    ");",
    `INSERT INTO sacrificial_data (id, label, amount) SELECT g, 'item-' || g, g * 17 FROM generate_series(1, ${sacrificialRows}) g;`,
  ].join("\n");
  assertExecOk(
    await exec(
      "pg-1",
      [psql, "-h", paths.socketDir, "-p", String(port), "-U", su, "-d", db, "-X", "-v", "ON_ERROR_STOP=1"],
      memberExecOptions(spec, { input: `${schemaSql}\n` }),
    ),
    "create schema on pg-1",
  );

  const infoQuery = [
    "SELECT",
    "  (SELECT system_identifier::text FROM pg_control_system()),",
    "  (SELECT count(*)::bigint FROM sacrificial_data),",
    "  (SELECT md5(coalesce(string_agg(id::text || ':' || label || ':' || amount::text, '|' ORDER BY id), '')) FROM sacrificial_data);",
  ].join(" ");
  const infoRes = assertExecOk(
    await exec(
      "pg-1",
      [psql, "-h", paths.socketDir, "-p", String(port), "-U", su, "-d", db, "-X", "-At", "-F", "|", "-c", infoQuery],
      memberExecOptions(spec),
    ),
    "read primary metadata on pg-1",
  );
  const parts = infoRes.stdout.trim().split("|");
  const systemIdentifier = parts[0] ?? "";
  const sacrificialRowCount = Number(parts[1] ?? "0");
  const sacrificialChecksum = parts[2] ?? "";
  if (!systemIdentifier || !sacrificialChecksum || sacrificialRowCount !== sacrificialRows) {
    throw new Error(`unexpected primary metadata output: ${infoRes.stdout.trim()}`);
  }
  return { systemIdentifier, sacrificialChecksum, sacrificialRowCount };
}

async function setupReplica(exec: MemberExec, spec: PgClusterSpec, replica: ReplicaName): Promise<void> {
  const paths = resolveMemberPaths(spec, replica);
  const pgBasebackup = pgBin(spec, "pg_basebackup");
  const pgCtl = pgBin(spec, "pg_ctl");
  const port = resolvePort(spec);
  const repl = resolveReplicationUser(spec);
  const listen = spec.listenAddresses?.[replica] ?? "*";

  assertExecOk(
    await exec(
      replica,
      [
        "bash",
        "-c",
        [
          "set -eu",
          `rm -rf ${shellQuote(paths.dataDir)} ${shellQuote(paths.socketDir)}`,
          `mkdir -p ${shellQuote(paths.socketDir)}`,
          `chmod 0700 ${shellQuote(paths.socketDir)}`,
        ].join("\n"),
      ],
      memberExecOptions(spec),
    ),
    `reset directories on ${replica}`,
  );

  const baseEnv: Record<string, string> = { PGPASSFILE: paths.pgpass };
  const pg1Addr = spec.resolveHosts?.["pg-1"];
  if (pg1Addr) baseEnv.PGHOSTADDR = pg1Addr;

  assertExecOk(
    await exec(
      replica,
      [
        pgBasebackup,
        "-h", "pg-1",
        "-p", String(port),
        "-U", repl,
        "-D", paths.dataDir,
        "-S", slotName(replica),
        "-Fp",
        "-Xs",
        "-c", "fast",
      ],
      memberExecOptions(spec, { env: baseEnv }),
    ),
    `pg_basebackup on ${replica}`,
  );

  // primary_conninfo connects by host NAME (pg-1); hostaddr is added only for offline local runs without /etc/hosts.
  const connParts = [
    "host=pg-1",
    ...(pg1Addr ? [`hostaddr=${pg1Addr}`] : []),
    `port=${port}`,
    `user=${repl}`,
    `application_name=${replica}`,
    `passfile=${paths.pgpass}`,
  ];
  const autoConfLines = [
    "# Managed by parallax demo/postgres/setup.ts",
    `listen_addresses = '${listen}'`,
    `port = ${port}`,
    `unix_socket_directories = '${paths.socketDir}'`,
    "hot_standby = 'on'",
    `primary_conninfo = '${connParts.join(" ")}'`,
    `primary_slot_name = '${slotName(replica)}'`,
  ];
  if (spec.libDir) {
    autoConfLines.push(`dynamic_library_path = '${spec.libDir}:$libdir'`);
  }

  const confScript = [
    "set -eu",
    `touch ${shellQuote(`${paths.dataDir}/standby.signal`)}`,
    `cat > ${shellQuote(`${paths.dataDir}/postgresql.auto.conf`)}`,
    `chmod 0600 ${shellQuote(`${paths.dataDir}/postgresql.auto.conf`)}`,
  ].join("\n");
  assertExecOk(
    await exec(replica, ["bash", "-c", confScript], memberExecOptions(spec, { input: `${autoConfLines.join("\n")}\n` })),
    `configure standby on ${replica}`,
  );

  assertExecOk(
    await exec(
      replica,
      [pgCtl, "-D", paths.dataDir, "-l", paths.pgLog, "-w", "start"],
      memberExecOptions(spec),
    ),
    `start replica ${replica}`,
  );
}

async function waitForStreaming(exec: MemberExec, spec: PgClusterSpec, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  const psql = pgBin(spec, "psql");
  const port = resolvePort(spec);
  const su = resolveSuperuser(spec);
  const db = resolveDatabase(spec);
  const pg1Paths = resolveMemberPaths(spec, "pg-1");

  let lastState = "none";
  let lastReplicaState = "unchecked";
  while (performance.now() < deadline) {
    const res = await exec(
      "pg-1",
      [
        psql,
        "-h", pg1Paths.socketDir,
        "-p", String(port),
        "-U", su,
        "-d", db,
        "-X", "-At", "-F", "|",
        "-c", "SELECT application_name, state FROM pg_stat_replication ORDER BY application_name;",
      ],
      memberExecOptions(spec),
    );
    if (res.code === 0) {
      const rows = res.stdout.trim().split("\n").filter(Boolean);
      const map = new Map<string, string>();
      for (const line of rows) {
        const [app, state] = line.split("|");
        if (app && state) map.set(app, state);
      }
      lastState = rows.join(", ") || "empty";
      if (REPLICAS.every((r) => map.get(r) === "streaming")) {
        const replicaChecks = await Promise.all(
          REPLICAS.map(async (r) => {
            const rp = resolveMemberPaths(spec, r);
            const rr = await exec(
              r,
              [
                psql,
                "-h", rp.socketDir,
                "-p", String(port),
                "-U", su,
                "-d", db,
                "-X", "-At", "-F", "|",
                "-c", "SELECT pg_is_in_recovery(), coalesce((SELECT status FROM pg_stat_wal_receiver LIMIT 1), 'none');",
              ],
              memberExecOptions(spec),
            );
            const ok = rr.code === 0 && rr.stdout.trim() === "t|streaming";
            const summary = rr.code === 0 ? rr.stdout.trim() : `exit=${rr.code} ${rr.stderr.trim()}`;
            return { ok, text: `${r}:${summary}` };
          }),
        );
        lastReplicaState = replicaChecks.map((c) => c.text).join("; ");
        if (replicaChecks.every((c) => c.ok)) return;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `timed out after ${timeoutMs}ms waiting for replicas to stream (pg_stat_replication: ${lastState}; replicas: ${lastReplicaState})`,
  );
}

export async function setupPostgresCluster(
  exec: MemberExec,
  spec: PgClusterSpec,
  options?: SetupOptions,
): Promise<SetupResult> {
  if (spec.allowedCidrs.length === 0) {
    throw new Error("PgClusterSpec.allowedCidrs must include at least one CIDR range");
  }
  const streamingTimeoutMs = options?.streamingTimeoutMs ?? 30_000;
  const sacrificialRows = options?.sacrificialRows ?? SACRIFICIAL_DEFAULT_ROWS;

  // Generated per run, never printed or written to evidence.
  const password = randomBytes(24).toString("base64url");

  await Promise.all(MEMBERS.map((m) => prepareMemberDir(exec, spec, m)));
  await Promise.all(MEMBERS.map((m) => stopExistingMember(exec, spec, m)));
  await Promise.all(MEMBERS.map((m) => writePgPass(exec, spec, m, password)));

  const meta = await setupPrimary(exec, spec, password, sacrificialRows);
  await Promise.all(REPLICAS.map((r) => setupReplica(exec, spec, r)));
  await waitForStreaming(exec, spec, streamingTimeoutMs);

  // Verify servers are reachable via local Unix socket after startup.
  for (const s of SERVERS) {
    const p = resolveMemberPaths(spec, s);
    assertExecOk(
      await exec(
        s,
        [pgBin(spec, "psql"), "-h", p.socketDir, "-p", String(resolvePort(spec)), "-U", resolveSuperuser(spec), "-d", resolveDatabase(spec), "-X", "-At", "-c", "SELECT 1;"],
        memberExecOptions(spec),
      ),
      `verify local query on ${s}`,
    );
  }

  return {
    authMethod: "scram-sha-256",
    ...meta,
  };
}
