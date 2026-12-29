/**
 * Shared types and helpers for the four-machine PostgreSQL demonstration.
 */
import type { Call, Cloud, ExecOptions, ExecResult } from "../../cli/src/types.ts";

export type MemberName = "pg-1" | "pg-2" | "pg-3" | "client";
export type ServerName = "pg-1" | "pg-2" | "pg-3";
export type ReplicaName = "pg-2" | "pg-3";

export const MEMBERS: readonly MemberName[] = ["pg-1", "pg-2", "pg-3", "client"] as const;
export const SERVERS: readonly ServerName[] = ["pg-1", "pg-2", "pg-3"] as const;
export const REPLICAS: readonly ReplicaName[] = ["pg-2", "pg-3"] as const;

export const WRITER_APP = "parallax-writer";
export const IDLE_APP = "parallax-idle";

export type MemberExec = (
  member: MemberName,
  command: readonly string[],
  options?: ExecOptions,
) => Promise<ExecResult>;

export function cloudExec(
  cloud: Cloud,
  machines: Readonly<Record<MemberName, string>>,
  call: Call,
): MemberExec {
  return (member, command, options) => cloud.exec(machines[member], command, options ?? {}, call);
}

export interface PgClusterSpec {
  readonly hosts: Readonly<Record<MemberName, string>>;
  /** CIDR ranges admitted by pg_hba.conf (originals' range AND forks' range). */
  readonly allowedCidrs: readonly string[];
  readonly port?: number;
  readonly database?: string;
  readonly superuser?: string;
  readonly replicationUser?: string;
  /** OS user passed to ExecOptions.user (e.g. "postgres" in Virtax VMs; omit locally). */
  readonly osUser?: string;
  /** Working directory per member (single path on VMs, per-member map locally). */
  readonly workDir?: string | Readonly<Record<MemberName, string>>;
  /** PostgreSQL binary directory (defaults to PATH). */
  readonly binDir?: string;
  /** PostgreSQL share directory for initdb -L (used by unpacked PG). */
  readonly shareDir?: string;
  /** Settings given to initdb, which the replicas take over with the base backup. */
  readonly initSettings?: readonly string[];
  /** PostgreSQL library directory for dynamic_library_path (used by unpacked PG). */
  readonly libDir?: string;
  /** Hostname-to-IP map for offline local runs without /etc/hosts. */
  readonly resolveHosts?: Readonly<Record<MemberName, string>>;
  /** Explicit listen_addresses per server (defaults to "*" in VMs). */
  readonly listenAddresses?: Readonly<Record<ServerName, string>>;
  /** Extra postgresql.conf lines (e.g. dynamic_shared_memory_type = mmap for local container tests). */
  readonly extraConf?: readonly string[];
  /** Extra environment variables for exec calls. */
  readonly env?: Readonly<Record<string, string>>;
}

export interface ResolvedMemberPaths {
  readonly workDir: string;
  readonly dataDir: string;
  readonly socketDir: string;
  readonly pgpass: string;
  readonly pgLog: string;
  readonly workloadDir: string;
}

export function resolvePort(spec: PgClusterSpec): number {
  return spec.port ?? 5432;
}

export function resolveDatabase(spec: PgClusterSpec): string {
  return spec.database ?? "parallax";
}

export function resolveSuperuser(spec: PgClusterSpec): string {
  return spec.superuser ?? "postgres";
}

export function resolveReplicationUser(spec: PgClusterSpec): string {
  return spec.replicationUser ?? "replicator";
}

export function resolveMemberPaths(spec: PgClusterSpec, member: MemberName): ResolvedMemberPaths {
  const base = spec.workDir === undefined
    ? "/var/lib/parallax-pg"
    : typeof spec.workDir === "string"
      ? spec.workDir
      : spec.workDir[member];
  return {
    workDir: base,
    dataDir: `${base}/data`,
    socketDir: `${base}/run`,
    pgpass: `${base}/.pgpass`,
    pgLog: `${base}/pg.log`,
    workloadDir: `${base}/workload`,
  };
}

export function pgBin(spec: PgClusterSpec, name: string): string {
  return spec.binDir ? `${spec.binDir}/${name}` : name;
}

export function memberExecOptions(
  spec: PgClusterSpec,
  extra?: { readonly input?: string; readonly env?: Readonly<Record<string, string>>; readonly asRoot?: boolean },
): ExecOptions {
  const mergedEnv: Record<string, string> = {};
  if (spec.env) Object.assign(mergedEnv, spec.env);
  if (extra?.env) Object.assign(mergedEnv, extra.env);
  const opts: { user?: string; input?: string; env?: Readonly<Record<string, string>> } = {};
  if (!extra?.asRoot && spec.osUser !== undefined) opts.user = spec.osUser;
  if (extra?.input !== undefined) opts.input = extra.input;
  if (Object.keys(mergedEnv).length > 0) opts.env = mergedEnv;
  return opts;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function assertExecOk(result: ExecResult, context: string): ExecResult {
  if (result.code !== 0) {
    const out = result.stdout.trim();
    const err = result.stderr.trim();
    const detail = [err, out].filter(Boolean).join(" | ");
    throw new Error(`${context} failed (exit ${result.code})${detail ? `: ${detail}` : ""}`);
  }
  return result;
}

/** Parse PostgreSQL LSN "HEX/HEX" into an exact unsigned 64-bit BigInt. */
export function parseLsn(lsn: string): bigint | null {
  const m = /^([0-9a-fA-F]+)\/([0-9a-fA-F]+)$/.exec(lsn.trim());
  if (!m || !m[1] || !m[2]) return null;
  const hi = BigInt(`0x${m[1]}`);
  const lo = BigInt(`0x${m[2]}`);
  if (lo > 0xffffffffn) return null;
  return (hi << 32n) | lo;
}

/** Returns -1, 0, 1, or null if either LSN is invalid. */
export function compareLsn(a: string, b: string): number | null {
  const pa = parseLsn(a);
  const pb = parseLsn(b);
  if (pa === null || pb === null) return null;
  if (pa < pb) return -1;
  if (pa > pb) return 1;
  return 0;
}

// ---------------------------------------------------------------- observations (plain JSON)

export interface ReplicationRow {
  readonly pid: number;
  readonly applicationName: string;
  readonly clientAddr: string | null;
  readonly clientPort: number | null;
  readonly backendStart: string;
  readonly state: string;
  readonly sentLsn: string | null;
  readonly replayLsn: string | null;
}

export interface ActivityRow {
  readonly pid: number;
  readonly applicationName: string;
  readonly clientAddr: string | null;
  readonly clientPort: number | null;
  readonly backendStart: string;
  readonly state: string | null;
}

export interface WorkloadStats {
  readonly count: number;
  readonly first: number;
  readonly last: number;
  readonly gaps: number;
  readonly repeats: number;
  readonly wrongValues: number;
}

export interface TableChecksum {
  readonly exists: boolean;
  readonly rowCount: number;
  readonly checksum: string | null;
}

export interface PrimaryObservation {
  readonly systemIdentifier: string;
  readonly timeline: number;
  readonly currentLsn: string;
  readonly replication: readonly ReplicationRow[];
  readonly clientSessions: readonly ActivityRow[];
  readonly workload: WorkloadStats;
  readonly sacrificialTable: TableChecksum;
  readonly markers: readonly string[];
}

export interface WalReceiverInfo {
  readonly pid: number;
  readonly status: string;
  readonly senderHost: string | null;
}

export interface ReplicaObservation {
  readonly member: ReplicaName;
  readonly inRecovery: boolean;
  readonly walReceiver: WalReceiverInfo | null;
  readonly lastReplayLsn: string | null;
  readonly workload: WorkloadStats;
  readonly sacrificialTable: TableChecksum;
  readonly markers: readonly string[];
}

export interface ClientProcessInfo {
  readonly pid: number | null;
  readonly alive: boolean;
  readonly startTime: string | null;
}

export interface ClientObservation {
  readonly writer: ClientProcessInfo & {
    readonly lastAckSeq: number | null;
    readonly lastAckBackendPid: number | null;
    readonly logLines: number;
    /** Acknowledged rows out of order, missing or from another server process, in the client's own log. */
    readonly logBreaks: number;
  };
  readonly idle: ClientProcessInfo & {
    readonly lastBackendPid: number | null;
  };
}

export interface BranchObservation {
  readonly version: 1;
  readonly capturedAt: string;
  readonly branch: string;
  readonly primary: PrimaryObservation | null;
  readonly replicas: Readonly<Record<ReplicaName, ReplicaObservation | null>>;
  readonly client: ClientObservation | null;
  readonly errors: readonly string[];
}

export interface FreshConnectionObservation {
  readonly ok: boolean;
  readonly serverAddr: string | null;
  readonly serverPort: number | null;
  readonly backendPid: number | null;
  readonly error: string | null;
}

export interface ProbeResult {
  /** The member of the fork that asked. */
  readonly from: MemberName;
  readonly target: string;
  /** A refusal is an answer: something was reached. Only `blocked` (no answer in time, or no route) shows isolation. */
  readonly outcome: "connected" | "refused" | "blocked" | "error";
  readonly detail: string;
  /** What the attempt to connect ended with, and the first line of what it said then; "" if it said nothing, or connected. `outcome` and `detail` follow from these two. */
  readonly code: number;
  readonly stderr: string;
}

/** What an attempt to connect that ended like this means (`probeTcp` in observe.ts runs it under `timeout`, which ends with 124 when the time is up). */
export function probeAnswer(code: number, stderr: string): Pick<ProbeResult, "outcome" | "detail"> {
  if (code === 0) return { outcome: "connected", detail: "connected" };
  const detail = stderr || (code === 124 ? "timed out" : `exit ${code}`);
  return { outcome: /connection refused|reset by peer/i.test(detail) ? "refused" : code === 124 || /timed out|unreachable|no route/i.test(detail) ? "blocked" : "error", detail };
}

export interface IsolationObservation {
  /** One from each member that asks: without it, no answer elsewhere says nothing. */
  readonly controls: readonly ProbeResult[];
  readonly internet: ProbeResult;
  readonly originals: readonly (ProbeResult & { readonly member: MemberName })[];
}

/** The address of an original, and who in the fork is to ask for it. */
export interface OriginalProbe {
  readonly member: MemberName;
  readonly from: MemberName;
  readonly host: string;
  readonly port: number;
}

/** Another member asks for each: a fork keeps its own old address on loopback, where it would answer itself. */
export function originalProbes(hosts: Readonly<Record<MemberName, string>>, port: number): OriginalProbe[] {
  return MEMBERS.map((member) => ({ member, from: member === "client" ? "pg-2" : "client", host: hosts[member], port }));
}

export interface MigrationObservation {
  readonly addedColumn: boolean;
  readonly rewrittenRows: number;
  readonly dropped: boolean;
  readonly dropLsn: string | null;
  readonly error: string | null;
}

export interface AttemptMeta {
  readonly version: 1;
  readonly attempt: string;
  readonly forkChallengeToken: string;
  readonly originalChallengeToken: string;
  readonly forkProgressLsn: string | null;
  readonly originalProgressLsn: string | null;
  readonly expectedOriginalChecksum: string | null;
  readonly expectedOriginalRowCount: number | null;
  readonly expectedForkPg1Ip: string | null;
  /** Written down before the fork: exactly these have to be tried. */
  readonly originalProbes: readonly OriginalProbe[] | null;
  /** The coordinator's operation, once its fork is there. */
  readonly operation?: string;
}

/** What the evidence of one attempt has to be about. */
export interface AttemptIdentity {
  readonly attempt: string;
  readonly operation: string;
  /** The address of the fork's pg-1. */
  readonly forkPg1Ip: string;
  /** The port of every server. */
  readonly port: number;
  /** What has to be tried from the fork, and not reached: each original, and an address outside. */
  readonly probes: readonly OriginalProbe[];
  readonly internet: string;
  /** The address of each original, as the primary sees its connections come from: that of the client's sessions and of the replicas' receivers, in the fork as well. */
  readonly addresses: Readonly<Record<MemberName, string>>;
}

export interface BranchCheckEvidence {
  readonly meta: AttemptMeta | null;
  readonly beforeFork: BranchObservation | null;
  readonly forkInitial: BranchObservation | null;
  readonly forkAfterOps: BranchObservation | null;
  /** The originals after the removal, and once more after they have gone on. */
  readonly originalInitial: BranchObservation | null;
  readonly originalAfterFork: BranchObservation | null;
  readonly freshConnection: FreshConnectionObservation | null;
  readonly isolation: IsolationObservation | null;
  readonly migration: MigrationObservation | null;
}

export interface JudgeVerdict {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly mandatory: boolean;
}
