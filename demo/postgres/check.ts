/**
 * ForkRequest.check hook and post-removal follow-up check for the PostgreSQL demo.
 * Every observation is written atomically to JSON files in the attempt evidence directory
 * before the pure judge reads and evaluates them.
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Call, CheckResult, Cloud, ForkResult, ReadyFork, RecoverResult } from "../../cli/src/types.ts";
import {
  ALL_EVIDENCE_FILENAMES,
  EVIDENCE_FILES,
  EVIDENCE_OF,
  REQUIRED_CHECKS,
  allMandatoryPassed,
  judgeAttemptDir,
  judgeEvidenceDir,
  judgeForkPhaseDir,
  loadEvidenceDir,
} from "./judge.ts";
import {
  observeBranch,
  probeFreshConnection,
  probeIsolation,
  runDestructiveMigration,
  INTERNET,
  waitForReplicaReplay,
  writeBranchMarker,
  type IsolationTargets,
  type TcpTarget,
} from "./observe.ts";
import {
  MEMBERS,
  cloudExec,
  memberExecOptions,
  pgBin,
  resolveDatabase,
  resolveMemberPaths,
  resolvePort,
  originalProbes,
  resolveSuperuser,
  type AttemptMeta,
  type BranchObservation,
  type JudgeVerdict,
  type MemberExec,
  type MemberName,
  type OriginalProbe,
  type PgClusterSpec,
} from "./types.ts";

export { ALL_EVIDENCE_FILENAMES };

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  const fh = await open(tmpPath, "w", 0o600);
  try {
    await fh.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmpPath, filePath);
}

/** Each file says of which attempt it is (`checkAssociation` in judge.ts). */
const writeEvidence = (dir: string, name: string, value: object, token: string): Promise<void> => writeJsonAtomic(join(dir, name), { ...value, [EVIDENCE_OF]: token });

export interface ReadyForkMembers {
  readonly forkMachines: Readonly<Record<MemberName, string>>;
  readonly originalMachines: Readonly<Record<MemberName, string>>;
  readonly forkHosts: Readonly<Record<MemberName, string>>;
  readonly originalHosts: Readonly<Record<MemberName, string>>;
}

/** Resolve all four demo members from ReadyFork.members using control-plane machine IDs. */
export function resolveReadyForkMembers(fork: ReadyFork): ReadyForkMembers {
  const byName = new Map(fork.members.map((m) => [m.name, m]));
  const forkMachines = {} as Record<MemberName, string>;
  const originalMachines = {} as Record<MemberName, string>;
  const forkHosts = {} as Record<MemberName, string>;
  const originalHosts = {} as Record<MemberName, string>;

  for (const name of MEMBERS) {
    const entry = byName.get(name);
    if (!entry) {
      throw new Error(`ReadyFork ${fork.fork} (${fork.operation}) is missing member ${name}`);
    }
    forkMachines[name] = entry.fork;
    originalMachines[name] = entry.original;
    forkHosts[name] = entry.new;
    originalHosts[name] = entry.old;
  }
  return { forkMachines, originalMachines, forkHosts, originalHosts };
}

async function waitForWorkloadAdvance(
  exec: MemberExec,
  spec: PgClusterSpec,
  minLastExclusive: number,
  timeoutMs: number,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  const paths = resolveMemberPaths(spec, "pg-1");
  while (performance.now() < deadline) {
    const res = await exec(
      "pg-1",
      [
        pgBin(spec, "psql"),
        "-h", paths.socketDir,
        "-p", String(resolvePort(spec)),
        "-U", resolveSuperuser(spec),
        "-d", resolveDatabase(spec),
        "-X", "-At",
        "-c", "SELECT coalesce(max(seq), 0)::bigint FROM workload_rows;",
      ],
      memberExecOptions(spec),
    );
    if (res.code === 0) {
      const cur = Number(res.stdout.trim());
      if (Number.isFinite(cur) && cur > minLastExclusive) return;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
}

export interface PrepareResult {
  readonly beforeFork: BranchObservation;
  readonly meta: AttemptMeta;
}

/** Observe originals before the fork and save before-fork.json and meta.json. */
export async function prepareBeforeFork(
  originalExec: MemberExec,
  originalSpec: PgClusterSpec,
  evidenceDir: string,
  attemptId: string,
  /** For tests on one host, where no original is out of reach. */
  probes: readonly OriginalProbe[] = originalProbes(originalSpec.hosts, resolvePort(originalSpec)),
): Promise<PrepareResult> {
  await mkdir(evidenceDir, { recursive: true, mode: 0o700 });
  const beforeFork = await observeBranch(originalExec, originalSpec, "original-before");
  const nonce = randomBytes(6).toString("hex"), token = `challenge-fork-${attemptId}-${nonce}`;
  await writeEvidence(evidenceDir, EVIDENCE_FILES.beforeFork, beforeFork, token);

  const meta: AttemptMeta = {
    version: 1,
    attempt: attemptId,
    forkChallengeToken: token,
    originalChallengeToken: `challenge-orig-${attemptId}-${nonce}`,
    forkProgressLsn: null,
    originalProgressLsn: null,
    expectedOriginalChecksum: beforeFork.primary?.sacrificialTable.checksum ?? null,
    expectedOriginalRowCount: beforeFork.primary?.sacrificialTable.rowCount ?? null,
    expectedForkPg1Ip: null,
    originalProbes: probes,
  };
  await writeEvidence(evidenceDir, EVIDENCE_FILES.meta, meta, token);
  return { beforeFork, meta };
}

export interface ForkCheckParams {
  readonly forkExec: MemberExec;
  readonly forkSpec: PgClusterSpec;
  readonly originalExec?: MemberExec;
  readonly originalSpec?: PgClusterSpec;
  readonly evidenceDir: string;
  readonly isolationTargets: IsolationTargets;
  readonly expectedForkPg1Ip?: string | null;
  /** The coordinator's operation, if one made the fork. */
  readonly operation?: string;
  readonly workloadAdvanceTimeoutMs?: number;
  readonly replayTimeoutMs?: number;
}

/** Execute all in-fork checks, save observations to evidenceDir, and judge from disk. */
export async function runForkChecks(params: ForkCheckParams): Promise<{
  readonly checkResult: CheckResult;
  readonly verdicts: readonly JudgeVerdict[];
  readonly meta: AttemptMeta;
}> {
  const {
    forkExec,
    forkSpec,
    originalExec,
    originalSpec,
    evidenceDir,
    isolationTargets,
  } = params;
  const advanceTimeoutMs = params.workloadAdvanceTimeoutMs ?? 6_000;
  const replayTimeoutMs = params.replayTimeoutMs ?? 10_000;

  const loaded = await loadEvidenceDir(evidenceDir);
  if (!loaded.meta) {
    const verdicts = await judgeForkPhaseDir(evidenceDir);
    return {
      checkResult: { ok: false, detail: "missing meta.json before fork check" },
      verdicts,
      meta: {
        version: 1,
        attempt: "unknown",
        forkChallengeToken: "",
        originalChallengeToken: "",
        forkProgressLsn: null,
        originalProgressLsn: null,
        expectedOriginalChecksum: null,
        expectedOriginalRowCount: null,
        expectedForkPg1Ip: params.expectedForkPg1Ip ?? null,
        originalProbes: null,
      },
    };
  }

  // 1. Capture fork state immediately after activation.
  const forkInitial = await observeBranch(forkExec, forkSpec, "fork-initial");
  await writeEvidence(evidenceDir, EVIDENCE_FILES.forkInitial, forkInitial, loaded.meta.forkChallengeToken);

  // 2. Wait for the inherited writer to go on in the fork. Two rows more: the first of them has then been acknowledged.
  await waitForWorkloadAdvance(forkExec, forkSpec, (forkInitial.primary?.workload.last ?? 0) + 1, advanceTimeoutMs);

  // 3. Write unique divergence challenge rows in the fork (and original if accessible while fork runs).
  await writeBranchMarker(forkExec, forkSpec, "challenge", "fork", loaded.meta.forkChallengeToken);
  if (originalExec && originalSpec) {
    await writeBranchMarker(originalExec, originalSpec, "challenge", "original", loaded.meta.originalChallengeToken);
  }

  // 4. Run the destructive migration in the fork only.
  const migration = await runDestructiveMigration(forkExec, forkSpec);
  await writeEvidence(evidenceDir, EVIDENCE_FILES.migration, migration, loaded.meta.forkChallengeToken);

  // 5. Write progress marker in the fork (after challenge, writes, and drop) and wait for both replicas.
  const forkProgressLsn = await writeBranchMarker(
    forkExec,
    forkSpec,
    "progress",
    "fork",
    `progress-fork-${loaded.meta.attempt}-${randomBytes(4).toString("hex")}`,
  );
  await waitForReplicaReplay(forkExec, forkSpec, forkProgressLsn, replayTimeoutMs);

  // 6. Test fresh connection by name and network isolation from fork client.
  const [freshConnection, isolation] = await Promise.all([
    probeFreshConnection(forkExec, forkSpec),
    probeIsolation(forkExec, forkSpec, isolationTargets),
  ]);
  await Promise.all([
    writeEvidence(evidenceDir, EVIDENCE_FILES.freshConnection, freshConnection, loaded.meta.forkChallengeToken),
    writeEvidence(evidenceDir, EVIDENCE_FILES.isolation, isolation, loaded.meta.forkChallengeToken),
  ]);

  // 7. Capture post-operations fork state and update meta.json.
  const forkAfterOps = await observeBranch(forkExec, forkSpec, "fork-after");
  await writeEvidence(evidenceDir, EVIDENCE_FILES.forkAfterOps, forkAfterOps, loaded.meta.forkChallengeToken);

  const updatedMeta: AttemptMeta = {
    ...loaded.meta,
    forkProgressLsn,
    ...(params.operation === undefined ? {} : { operation: params.operation }),
    expectedForkPg1Ip: params.expectedForkPg1Ip !== undefined ? params.expectedForkPg1Ip : forkSpec.hosts["pg-1"],
  };
  await writeEvidence(evidenceDir, EVIDENCE_FILES.meta, updatedMeta, loaded.meta.forkChallengeToken);

  // 8. Judge strictly from saved files.
  const verdicts = await judgeForkPhaseDir(evidenceDir);
  const ok = allMandatoryPassed(verdicts);
  const failed = verdicts.filter((v) => v.mandatory && !v.ok);
  const detail = ok
    ? `all ${verdicts.length} fork checks passed`
    : failed.map((v) => `${v.name}: ${v.detail}`).join("; ");
  return { checkResult: { ok, detail }, verdicts, meta: updatedMeta };
}

export interface OriginalFollowUpParams {
  readonly originalExec: MemberExec;
  readonly originalSpec: PgClusterSpec;
  readonly evidenceDir: string;
  readonly workloadAdvanceTimeoutMs?: number;
  readonly replayTimeoutMs?: number;
}

/** Run the post-removal follow-up check on the originals, save observations, and run the full judge. */
export async function runOriginalFollowUp(params: OriginalFollowUpParams): Promise<readonly JudgeVerdict[]> {
  const { originalExec, originalSpec, evidenceDir } = params;
  const advanceTimeoutMs = params.workloadAdvanceTimeoutMs ?? 6_000;
  const replayTimeoutMs = params.replayTimeoutMs ?? 10_000;

  const loaded = await loadEvidenceDir(evidenceDir);
  if (!loaded.meta) {
    return judgeEvidenceDir(evidenceDir);
  }

  const originalInitial = await observeBranch(originalExec, originalSpec, "original-initial");
  await writeEvidence(evidenceDir, EVIDENCE_FILES.originalInitial, originalInitial, loaded.meta.forkChallengeToken);
  await waitForWorkloadAdvance(originalExec, originalSpec, (originalInitial.primary?.workload.last ?? 0) + 1, advanceTimeoutMs);

  // Ensure original challenge row exists (idempotent if already written during fork phase).
  const safeToken = loaded.meta.originalChallengeToken.replaceAll("'", "''");
  const pg1Paths = resolveMemberPaths(originalSpec, "pg-1");
  await originalExec(
    "pg-1",
    [
      pgBin(originalSpec, "psql"),
      "-h", pg1Paths.socketDir,
      "-p", String(resolvePort(originalSpec)),
      "-U", resolveSuperuser(originalSpec),
      "-d", resolveDatabase(originalSpec),
      "-X", "-At", "-v", "ON_ERROR_STOP=1",
      "-c", `INSERT INTO branch_markers (kind, branch, token) VALUES ('challenge', 'original', '${safeToken}') ON CONFLICT (token) DO NOTHING;`,
    ],
    memberExecOptions(originalSpec),
  );

  // Write post-fork progress marker on originals and wait for both original replicas to replay it.
  const originalProgressLsn = await writeBranchMarker(
    originalExec,
    originalSpec,
    "progress",
    "original",
    `progress-orig-${loaded.meta.attempt}-${randomBytes(4).toString("hex")}`,
  );
  await waitForReplicaReplay(originalExec, originalSpec, originalProgressLsn, replayTimeoutMs);

  const originalAfterFork = await observeBranch(originalExec, originalSpec, "original-after");
  await writeEvidence(evidenceDir, EVIDENCE_FILES.originalAfterFork, originalAfterFork, loaded.meta.forkChallengeToken);

  const updatedMeta: AttemptMeta = {
    ...loaded.meta,
    originalProgressLsn,
  };
  await writeEvidence(evidenceDir, EVIDENCE_FILES.meta, updatedMeta, loaded.meta.forkChallengeToken);

  return judgeEvidenceDir(evidenceDir);
}

export interface CloudPostgresCheckConfig {
  readonly cloud: Cloud;
  readonly originalMachines: Readonly<Record<MemberName, string>>;
  readonly originalSpec: PgClusterSpec;
  /** Optional internet probe target override (defaults to 1.1.1.1:443). */
  readonly internetTarget?: TcpTarget;
  readonly isolationTimeoutSec?: number;
  readonly workloadAdvanceTimeoutMs?: number;
  readonly replayTimeoutMs?: number;
}

export interface CloudPostgresHooks {
  beforeFork(attempt: number, attemptDir: string, call: Call): Promise<void>;
  forkCheck(attempt: number, attemptDir: string, fork: ReadyFork, call: Call): Promise<CheckResult>;
  afterRemoval(
    attempt: number,
    attemptDir: string,
    forkResult: ForkResult,
    removal: RecoverResult | null,
    call: Call,
  ): Promise<readonly JudgeVerdict[]>;
  /** Judges a recorded attempt, from its directory alone and against what the coordinator says that it made. */
  judge(attempt: number, attemptDir: string, forkResult: ForkResult): Promise<readonly JudgeVerdict[]>;
  readonly requiredEvidenceFiles: readonly string[];
  readonly requiredChecks: readonly string[];
}

const judgeOf = (port: number, internet: TcpTarget): CloudPostgresHooks["judge"] => (attempt, attemptDir, { operation, members }) => {
  const addresses = (which: "old" | "new") => Object.fromEntries(MEMBERS.map((name) => [name, members.find((m) => m.name === name)?.[which] ?? ""])) as Record<MemberName, string>;
  return judgeAttemptDir(attemptDir, { attempt: `attempt-${attempt}`, operation, forkPg1Ip: addresses("new")["pg-1"], port, probes: originalProbes(addresses("old"), port), internet: `${internet.host}:${internet.port}`, addresses: addresses("old") });
};

/**
 * Build the hooks combining ForkRequest.check (using ReadyFork machine IDs)
 * and the post-removal original follow-up check, ready for bench/reliability.ts.
 */
export function createCloudPostgresHooks(config: CloudPostgresCheckConfig): CloudPostgresHooks {
  const judge = judgeOf(resolvePort(config.originalSpec), config.internetTarget ?? INTERNET);
  return {
    requiredEvidenceFiles: ALL_EVIDENCE_FILENAMES,
    requiredChecks: REQUIRED_CHECKS,

    async beforeFork(attempt, attemptDir, call) {
      const origExec = cloudExec(config.cloud, config.originalMachines, call);
      await prepareBeforeFork(origExec, config.originalSpec, attemptDir, `attempt-${attempt}`);
    },

    async forkCheck(_attempt, attemptDir, fork, call) {
      const resolved = resolveReadyForkMembers(fork);
      const forkExec = cloudExec(config.cloud, resolved.forkMachines, call);
      const origExec = cloudExec(config.cloud, resolved.originalMachines, call);
      const port = resolvePort(config.originalSpec);

      const forkSpec: PgClusterSpec = {
        ...config.originalSpec,
        hosts: resolved.forkHosts,
      };
      const originalSpec: PgClusterSpec = {
        ...config.originalSpec,
        hosts: resolved.originalHosts,
      };
      const isolationTargets: IsolationTargets = {
        control: { host: resolved.forkHosts["pg-1"], port },
        originals: originalProbes(resolved.originalHosts, port),
        ...(config.internetTarget !== undefined ? { internet: config.internetTarget } : {}),
        ...(config.isolationTimeoutSec !== undefined ? { timeoutSec: config.isolationTimeoutSec } : {}),
      };

      const { checkResult } = await runForkChecks({
        forkExec,
        forkSpec,
        originalExec: origExec,
        originalSpec,
        evidenceDir: attemptDir,
        isolationTargets,
        expectedForkPg1Ip: resolved.forkHosts["pg-1"],
        operation: fork.operation,
        ...(config.workloadAdvanceTimeoutMs !== undefined
          ? { workloadAdvanceTimeoutMs: config.workloadAdvanceTimeoutMs }
          : {}),
        ...(config.replayTimeoutMs !== undefined ? { replayTimeoutMs: config.replayTimeoutMs } : {}),
      });
      return checkResult;
    },

    async afterRemoval(attempt, attemptDir, forkResult, _removal, call) {
      const origExec = cloudExec(config.cloud, config.originalMachines, call);
      await runOriginalFollowUp({
        originalExec: origExec,
        originalSpec: config.originalSpec,
        evidenceDir: attemptDir,
        ...(config.workloadAdvanceTimeoutMs !== undefined
          ? { workloadAdvanceTimeoutMs: config.workloadAdvanceTimeoutMs }
          : {}),
        ...(config.replayTimeoutMs !== undefined ? { replayTimeoutMs: config.replayTimeoutMs } : {}),
      });
      return judge(attempt, attemptDir, forkResult);
    },
    judge,
  };
}

/** Of a recorded attempt, without anything that is running: what `createCloudPostgresHooks` asks for with nothing set otherwise. */
export const postgresJudge: Pick<CloudPostgresHooks, "requiredEvidenceFiles" | "requiredChecks" | "judge"> = { requiredEvidenceFiles: ALL_EVIDENCE_FILENAMES, requiredChecks: REQUIRED_CHECKS, judge: judgeOf(5432, INTERNET) };
