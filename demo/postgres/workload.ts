/**
 * Persistent PostgreSQL workload running inside the `client` member:
 * 1. One persistent psql writer (`parallax-writer`) using \watch 0.1 with ON_ERROR_STOP=1
 *    (no reconnect ever), writing deterministic numbered rows one transaction at a time.
 * 2. One persistent idle-in-session psql connection (`parallax-idle`).
 */
import {
  IDLE_APP,
  WRITER_APP,
  assertExecOk,
  memberExecOptions,
  pgBin,
  resolveDatabase,
  resolveMemberPaths,
  resolvePort,
  resolveSuperuser,
  shellQuote,
  type MemberExec,
  type PgClusterSpec,
} from "./types.ts";

export interface WorkloadOptions {
  /** Write interval in seconds. Default 0.1 (100 ms). */
  readonly intervalSec?: number;
  /** Minimum acknowledged rows before startWorkload returns. Default 3. */
  readonly waitForRows?: number;
  /** Startup readiness timeout in ms. Default 15000. */
  readonly timeoutMs?: number;
}

export interface WorkloadHandle {
  readonly writerPid: number;
  readonly writerBackendPid: number;
  readonly idlePid: number;
  readonly idleBackendPid: number;
}

export function buildWriterSql(intervalSec: number): string {
  return [
    "WITH next_n AS (",
    "  UPDATE workload_counter SET last_seq = last_seq + 1 WHERE id = 1 RETURNING last_seq AS n",
    ")",
    "INSERT INTO workload_rows (seq, payload, backend_pid)",
    "SELECT n, 'row-' || n || '-' || md5('parallax-v1:' || n::text), pg_backend_pid()",
    "FROM next_n",
    "RETURNING seq, pg_backend_pid()",
    `\\watch ${intervalSec}`,
    "",
  ].join("\n");
}

export async function stopWorkload(exec: MemberExec, spec: PgClusterSpec): Promise<void> {
  const paths = resolveMemberPaths(spec, "client");
  const wdir = paths.workloadDir;
  const script = [
    "set -u",
    `for f in ${shellQuote(`${wdir}/writer.pid`)} ${shellQuote(`${wdir}/idle.pid`)}; do`,
    '  if [ -f "$f" ]; then',
    '    p=$(cat "$f" 2>/dev/null || true)',
    '    if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then',
    '      kill -TERM "$p" 2>/dev/null || true',
    "      for _ in 1 2 3 4 5 6 7 8 9 10; do",
    '        kill -0 "$p" 2>/dev/null || break',
    "        sleep 0.05",
    "      done",
    '      kill -KILL "$p" 2>/dev/null || true',
    "    fi",
    '    rm -f "$f"',
    "  fi",
    "done",
  ].join("\n");
  await exec("client", ["bash", "-c", script], memberExecOptions(spec));
}

export async function startWorkload(
  exec: MemberExec,
  spec: PgClusterSpec,
  options?: WorkloadOptions,
): Promise<WorkloadHandle> {
  const intervalSec = options?.intervalSec ?? 0.1;
  const waitForRows = options?.waitForRows ?? 3;
  const timeoutMs = options?.timeoutMs ?? 15_000;

  const paths = resolveMemberPaths(spec, "client");
  const wdir = paths.workloadDir;
  const psql = pgBin(spec, "psql");
  const port = resolvePort(spec);
  const su = resolveSuperuser(spec);
  const db = resolveDatabase(spec);

  await stopWorkload(exec, spec);

  const sqlPath = `${wdir}/writer.sql`;
  const prepScript = [
    "set -eu",
    `mkdir -p ${shellQuote(wdir)}`,
    `chmod 0700 ${shellQuote(wdir)}`,
    `rm -f ${shellQuote(`${wdir}/writer.log`)} ${shellQuote(`${wdir}/writer.err`)} ${shellQuote(`${wdir}/idle.log`)} ${shellQuote(`${wdir}/idle.err`)} ${shellQuote(`${wdir}/idle.fifo`)}`,
    `cat > ${shellQuote(sqlPath)}`,
    `mkfifo ${shellQuote(`${wdir}/idle.fifo`)}`,
  ].join("\n");
  assertExecOk(
    await exec("client", ["bash", "-c", prepScript], memberExecOptions(spec, { input: buildWriterSql(intervalSec) })),
    "prepare workload directory on client",
  );

  const connEnv: Record<string, string> = { PGPASSFILE: paths.pgpass };
  const pg1Addr = spec.resolveHosts?.["pg-1"];
  if (pg1Addr) connEnv.PGHOSTADDR = pg1Addr;

  // Launch writer psql detached (exact psql PID recorded in writer.pid).
  const launchWriter = [
    "set -eu",
    `export PGAPPNAME=${shellQuote(WRITER_APP)}`,
    `setsid bash -c 'exec stdbuf -oL "$1" -h pg-1 -p "$2" -U "$3" -d "$4" -X -At -F "|" -v ON_ERROR_STOP=1 -f "$5" >"$6" 2>"$7"' _ ${shellQuote(psql)} ${shellQuote(String(port))} ${shellQuote(su)} ${shellQuote(db)} ${shellQuote(sqlPath)} ${shellQuote(`${wdir}/writer.log`)} ${shellQuote(`${wdir}/writer.err`)} </dev/null >/dev/null 2>&1 &`,
    `echo $! > ${shellQuote(`${wdir}/writer.pid`)}`,
    `cat ${shellQuote(`${wdir}/writer.pid`)}`,
  ].join("\n");
  const writerStart = assertExecOk(
    await exec("client", ["bash", "-c", launchWriter], memberExecOptions(spec, { env: connEnv })),
    "start workload writer on client",
  );
  const writerPid = Number(writerStart.stdout.trim());

  // Launch persistent idle-in-session psql detached (FIFO open rw on fd 3 keeps stdin open without extra sleeper).
  const launchIdle = [
    "set -eu",
    `export PGAPPNAME=${shellQuote(IDLE_APP)}`,
    `setsid bash -c 'exec 3<>"$1"; printf "SELECT pg_backend_pid();\\n" >&3; exec stdbuf -oL "$2" -h pg-1 -p "$3" -U "$4" -d "$5" -X -At -v ON_ERROR_STOP=1 <&3 >"$6" 2>"$7"' _ ${shellQuote(`${wdir}/idle.fifo`)} ${shellQuote(psql)} ${shellQuote(String(port))} ${shellQuote(su)} ${shellQuote(db)} ${shellQuote(`${wdir}/idle.log`)} ${shellQuote(`${wdir}/idle.err`)} </dev/null >/dev/null 2>&1 &`,
    `echo $! > ${shellQuote(`${wdir}/idle.pid`)}`,
    `cat ${shellQuote(`${wdir}/idle.pid`)}`,
  ].join("\n");
  const idleStart = assertExecOk(
    await exec("client", ["bash", "-c", launchIdle], memberExecOptions(spec, { env: connEnv })),
    "start idle session on client",
  );
  const idlePid = Number(idleStart.stdout.trim());

  if (!Number.isInteger(writerPid) || writerPid <= 0 || !Number.isInteger(idlePid) || idlePid <= 0) {
    throw new Error(`failed to record client workload PIDs (writer=${writerStart.stdout.trim()}, idle=${idleStart.stdout.trim()})`);
  }

  // Wait until writer has acknowledged at least waitForRows and idle session printed its backend pid.
  const deadline = performance.now() + timeoutMs;
  const pollScript = [
    "set -u",
    `w_alive=0; kill -0 ${writerPid} 2>/dev/null && w_alive=1`,
    `i_alive=0; kill -0 ${idlePid} 2>/dev/null && i_alive=1`,
    `w_lines=$(grep -cE '^[0-9]+\\|[0-9]+$' ${shellQuote(`${wdir}/writer.log`)} 2>/dev/null || echo 0)`,
    `w_last=$(grep -E '^[0-9]+\\|[0-9]+$' ${shellQuote(`${wdir}/writer.log`)} 2>/dev/null | tail -n 1 || true)`,
    `i_last=$(grep -E '^[0-9]+$' ${shellQuote(`${wdir}/idle.log`)} 2>/dev/null | tail -n 1 || true)`,
    'printf "%s\\t%s\\t%s\\t%s\\t%s\\n" "$w_alive" "$i_alive" "$w_lines" "$w_last" "$i_last"',
  ].join("\n");

  while (performance.now() < deadline) {
    const res = await exec("client", ["bash", "-c", pollScript], memberExecOptions(spec));
    if (res.code === 0) {
      const [wAlive, iAlive, wLinesStr, wLast, iLast] = res.stdout.trimEnd().split("\t");
      if (wAlive !== "1" || iAlive !== "1") {
        const errRes = await exec(
          "client",
          ["bash", "-c", `printf "writer.err: "; cat ${shellQuote(`${wdir}/writer.err`)} 2>/dev/null; printf " idle.err: "; cat ${shellQuote(`${wdir}/idle.err`)} 2>/dev/null`],
          memberExecOptions(spec),
        );
        throw new Error(`workload process exited during startup (writerAlive=${wAlive}, idleAlive=${iAlive}): ${errRes.stdout.trim()}`);
      }
      const wLines = Number(wLinesStr ?? "0");
      if (wLines >= waitForRows && wLast && iLast) {
        const wParts = wLast.split("|");
        const writerBackendPid = Number(wParts[1] ?? "0");
        const idleBackendPid = Number(iLast);
        if (writerBackendPid > 0 && idleBackendPid > 0) {
          return { writerPid, writerBackendPid, idlePid, idleBackendPid };
        }
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  const errRes = await exec(
    "client",
    ["bash", "-c", `printf "writer.err: "; cat ${shellQuote(`${wdir}/writer.err`)} 2>/dev/null; printf " idle.err: "; cat ${shellQuote(`${wdir}/idle.err`)} 2>/dev/null`],
    memberExecOptions(spec),
  );
  throw new Error(`timed out after ${timeoutMs}ms waiting for workload rows: ${errRes.stdout.trim()}`);
}
