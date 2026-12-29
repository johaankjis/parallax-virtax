/**
 * Offline integration tests against real PostgreSQL 17.12 processes via demo/postgres/local.ts.
 *
 * NOTE: A live memory fork cannot be made offline without KVM/Virtax.
 * For the healthy pair we use two separate real PostgreSQL topologies (127.0.1.x and 127.0.2.x)
 * to prove divergence, destructive migration isolation, fresh connections and network probes,
 * and we use before/after observations on the same topology where TCP connection identity
 * (pid, backend_start, client_port, /proc startTime) is judged.
 */
import assert from "node:assert/strict";
import { cp, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ReadyFork } from "../../cli/src/types.ts";
import {
  ALL_EVIDENCE_FILENAMES,
  prepareBeforeFork,
  resolveReadyForkMembers,
  runForkChecks,
  runOriginalFollowUp,
} from "./check.ts";
import {
  EVIDENCE_FILES,
  allMandatoryPassed,
  judgeAttemptDir,
  judgeEvidence,
  judgeEvidenceDir,
  loadEvidenceDir,
} from "./judge.ts";
import { DEFAULT_PG_ROOT, LocalTopology, findLocalPgRoot, pickFreePort } from "./local.ts";
import {
  observeBranch,
  probeIsolation,
  waitForReplicaReplay,
  writeBranchMarker,
} from "./observe.ts";
import { replicationRole, setupPostgresCluster } from "./setup.ts";
import {
  assertExecOk,
  memberExecOptions,
  pgBin,
  resolveDatabase,
  resolveMemberPaths,
  resolvePort,
  resolveSuperuser,
  originalProbes,
  type BranchCheckEvidence,
  type IsolationObservation,
} from "./types.ts";
import { startWorkload, stopWorkload } from "./workload.ts";

const pgInstall = findLocalPgRoot();
const skipReason = pgInstall
  ? false
  : `unpacked PostgreSQL 17 not found at ${process.env.PARALLAX_PG_ROOT ?? DEFAULT_PG_ROOT}`;

async function runPrimarySql(topo: LocalTopology, sql: string): Promise<string> {
  const paths = resolveMemberPaths(topo.spec, "pg-1");
  const res = assertExecOk(
    await topo.exec(
      "pg-1",
      [
        pgBin(topo.spec, "psql"),
        "-h", paths.socketDir,
        "-p", String(resolvePort(topo.spec)),
        "-U", resolveSuperuser(topo.spec),
        "-d", resolveDatabase(topo.spec),
        "-X", "-At", "-v", "ON_ERROR_STOP=1",
        "-c", sql,
      ],
      memberExecOptions(topo.spec),
    ),
    `primary SQL: ${sql}`,
  );
  return res.stdout.trim();
}

async function runReplicaSql(topo: LocalTopology, replica: "pg-2" | "pg-3", sql: string): Promise<string> {
  const paths = resolveMemberPaths(topo.spec, replica);
  const res = assertExecOk(
    await topo.exec(
      replica,
      [
        pgBin(topo.spec, "psql"),
        "-h", paths.socketDir,
        "-p", String(resolvePort(topo.spec)),
        "-U", resolveSuperuser(topo.spec),
        "-d", resolveDatabase(topo.spec),
        "-X", "-At", "-v", "ON_ERROR_STOP=1",
        "-c", sql,
      ],
      memberExecOptions(topo.spec),
    ),
    `replica ${replica} SQL: ${sql}`,
  );
  return res.stdout.trim();
}

test("ReadyFork member mapping uses fork machine IDs and rejects incomplete groups", () => {
  const ready: ReadyFork = {
    operation: "op-0123456789abcdef",
    group: "pg",
    fork: "try-migration",
    network: "net-fork-1",
    members: [
      { name: "pg-1", original: "m-orig-1", fork: "m-fork-1", old: "10.64.0.11", new: "10.70.1.11", connections: 4 },
      { name: "pg-2", original: "m-orig-2", fork: "m-fork-2", old: "10.64.0.12", new: "10.70.1.12", connections: 1 },
      { name: "pg-3", original: "m-orig-3", fork: "m-fork-3", old: "10.64.0.13", new: "10.70.1.13", connections: 1 },
      { name: "client", original: "m-orig-4", fork: "m-fork-4", old: "10.64.0.14", new: "10.70.1.14", connections: 2 },
    ],
  };
  const resolved = resolveReadyForkMembers(ready);
  assert.equal(resolved.forkMachines["pg-1"], "m-fork-1");
  assert.equal(resolved.forkMachines.client, "m-fork-4");
  assert.equal(resolved.originalMachines["pg-2"], "m-orig-2");
  assert.equal(resolved.forkHosts["pg-1"], "10.70.1.11");
  assert.equal(resolved.originalHosts["pg-1"], "10.64.0.11");

  assert.throws(
    () => resolveReadyForkMembers({ ...ready, members: ready.members.slice(0, 3) }),
    /missing member client/,
  );
});

test("the wait for both replicas is also for what the primary has heard of them", async () => {
  let asked = 0;
  const exec = async (member: string) => ({ code: 0, stderr: "", stdout: member !== "pg-1" ? "0/20\n" : `pg-2 0/20\npg-3 ${(asked += 1) < 3 ? "0/10" : "0/20"}\n` });
  const spec = { hosts: { "pg-1": "a", "pg-2": "b", "pg-3": "c", client: "d" }, allowedCidrs: [] };
  assert.equal((await waitForReplicaReplay(exec, spec, "0/20", 5_000)).reached, true);
  assert.equal(asked, 3);
});

test("real PostgreSQL healthy pair: setup, workload, divergence, destructive migration, judge PASS, isolation & missing files", { skip: skipReason }, async (t) => {
  // Start two real topologies in parallel (originals on 127.0.1.x, second copy on 127.0.2.x).
  const [topoOrig, topoFork] = await Promise.all([
    LocalTopology.create({ subnet: 1, pg: pgInstall! }),
    LocalTopology.create({ subnet: 2, pg: pgInstall! }),
  ]);
  const evidenceRoot = await mkdtemp(join(tmpdir(), "parallax-ev-"));

  try {
    const [setupOrig, setupFork] = await Promise.all([
      setupPostgresCluster(topoOrig.exec, topoOrig.spec),
      setupPostgresCluster(topoFork.exec, topoFork.spec),
    ]);
    assert.equal(setupOrig.authMethod, "scram-sha-256");
    assert.equal(setupOrig.sacrificialRowCount, 50);
    assert.equal(setupOrig.sacrificialChecksum, setupFork.sacrificialChecksum);

    await Promise.all([
      startWorkload(topoOrig.exec, topoOrig.spec, { intervalSec: 0.08, waitForRows: 3 }),
      startWorkload(topoFork.exec, topoFork.spec, { intervalSec: 0.08, waitForRows: 3 }),
    ]);

    // An address no packet can be sent to stands in for a blocked one; a closed port only refuses, which is an answer.
    const blocked = { host: "255.255.255.255", port: 443 };
    const closedPort = await pickFreePort("127.0.0.1");
    const unreachable = originalProbes({ "pg-1": blocked.host, "pg-2": blocked.host, "pg-3": blocked.host, client: blocked.host }, 1).map((p, i) => ({ ...p, port: i + 1 }));

    const origEvDir = join(evidenceRoot, "orig-pair");
    const forkEvDir = join(evidenceRoot, "fork-self");

    // 1. Capture before-fork observations on both topologies.
    const [prepOrig, prepFork] = await Promise.all([
      prepareBeforeFork(topoOrig.exec, topoOrig.spec, origEvDir, "local-pair-1", unreachable),
      prepareBeforeFork(topoFork.exec, topoFork.spec, forkEvDir, "local-fork-1", unreachable),
    ]);

    assert.equal(prepOrig.beforeFork.errors.length, 0);
    assert.equal(prepOrig.beforeFork.primary?.replication.length, 2);
    assert.equal(prepOrig.beforeFork.primary?.clientSessions.length, 2);
    assert.equal(prepOrig.beforeFork.client?.writer.alive, true);
    assert.equal(prepOrig.beforeFork.client?.idle.alive, true);

    // 2. Run fork checks on topoFork (with its own before-fork baseline so identity checks run against
    //    real same-topology before/after observations, while also writing originalChallengeToken on topoOrig).
    const forkCheckOut = await runForkChecks({
      forkExec: topoFork.exec,
      forkSpec: topoFork.spec,
      originalExec: topoOrig.exec,
      originalSpec: topoOrig.spec,
      evidenceDir: forkEvDir,
      expectedForkPg1Ip: topoFork.hosts["pg-1"],
      isolationTargets: {
        control: { host: topoFork.hosts["pg-1"], port: topoFork.port },
        internet: blocked,
        originals: unreachable,
        timeoutSec: 2,
      },
    });
    assert.equal(forkCheckOut.checkResult.ok, true, `fork-phase checks failed: ${forkCheckOut.checkResult.detail}`);

    // 3. Run original follow-up on topoOrig (using the same challenge tokens from forkEvDir's meta
    //    so cross-branch divergence and destructive-migration checks judge both real topologies together).
    await runOriginalFollowUp({
      originalExec: topoOrig.exec,
      originalSpec: topoOrig.spec,
      evidenceDir: origEvDir,
    });

    // Load real saved evidence from both topologies.
    const forkSaved = await loadEvidenceDir(forkEvDir);
    const origSaved = await loadEvidenceDir(origEvDir);

    // Cross-branch proof: topoFork dropped sacrificial_data on all 3 servers, while topoOrig kept exact checksum.
    assert.equal(forkSaved.forkAfterOps?.primary?.sacrificialTable.exists, false);
    assert.equal(forkSaved.forkAfterOps?.replicas["pg-2"]?.sacrificialTable.exists, false);
    assert.equal(forkSaved.forkAfterOps?.replicas["pg-3"]?.sacrificialTable.exists, false);

    assert.equal(origSaved.originalAfterFork?.primary?.sacrificialTable.exists, true);
    assert.equal(origSaved.originalAfterFork?.primary?.sacrificialTable.checksum, setupOrig.sacrificialChecksum);
    assert.equal(origSaved.originalAfterFork?.replicas["pg-2"]?.sacrificialTable.checksum, setupOrig.sacrificialChecksum);
    assert.equal(origSaved.originalAfterFork?.replicas["pg-3"]?.sacrificialTable.checksum, setupOrig.sacrificialChecksum);

    // Build a complete 12-check healthy evidence set from real observations:
    // - Original identity/rows/progress: topoOrig before -> topoOrig after
    // - Fork identity/rows/progress: topoFork before -> topoFork after (same topology since offline cannot memory-fork)
    // - Cross-branch divergence & destructive migration: topoFork vs topoOrig
    // First test original-side identity/rows/progress + cross-branch divergence & migration directly:
    const origFollowUpVerdicts = await judgeEvidenceDir(origEvDir);
    const origByName = new Map(origFollowUpVerdicts.map((v) => [v.name, v]));
    for (const name of ["replication-original", "client-original", "rows-original", "progress-original"]) {
      assert.equal(origByName.get(name)?.ok, true, `${name} failed: ${origByName.get(name)?.detail}`);
    }

    // Write original-after.json from topoOrig (and ensure topoOrig has forkEvDir's originalChallengeToken)
    // into a unified healthy directory where beforeFork aligns with topoOrig for original checks
    // and we verify all 12 checks pass on a single topology's before/after + cross-branch pair.
    const origProgressLsn2 = await writeBranchMarker(
      topoOrig.exec,
      topoOrig.spec,
      "progress",
      "original",
      "progress-orig-pair-check",
    );
    await waitForReplicaReplay(topoOrig.exec, topoOrig.spec, origProgressLsn2, 10_000);
    const origAfter2 = await observeBranch(topoOrig.exec, topoOrig.spec, "original-after");

    // Verify cross-branch divergence and destructive-migration with real topoFork + real topoOrig:
    const crossBranchEvidence: BranchCheckEvidence = {
      meta: {
        ...forkSaved.meta!,
        originalProgressLsn: origProgressLsn2,
      },
      beforeFork: prepFork.beforeFork,
      forkInitial: forkSaved.forkInitial,
      forkAfterOps: forkSaved.forkAfterOps,
      originalInitial: origSaved.originalInitial,
      originalAfterFork: origAfter2,
      freshConnection: forkSaved.freshConnection,
      isolation: forkSaved.isolation,
      migration: forkSaved.migration,
    };
    const crossVerdicts = judgeEvidence(crossBranchEvidence);
    const crossByName = new Map(crossVerdicts.map((v) => [v.name, v]));
    for (const name of [
      "replication-fork",
      "client-fork",
      "rows-fork",
      "progress-fork",
      "progress-original",
      "divergence",
      "destructive-migration",
      "fresh-connection",
      "isolation",
    ]) {
      assert.equal(crossByName.get(name)?.ok, true, `${name} failed: ${crossByName.get(name)?.detail}`);
    }

    // Full 12/12 PASS directory using same-topology connection identity (topoFork before/after) + real cross-branch state:
    const fullPassDir = join(evidenceRoot, "full-pass");
    await cp(forkEvDir, fullPassDir, { recursive: true });
    // For the single-directory 12/12 judge test, keep topoOrig's real data/markers/sacrificialTable
    // while using topoFork's baseline connection identity where offline cannot create a memory fork.
    const origAfterAligned = {
      ...origAfter2,
      primary: {
        ...origAfter2.primary!,
        systemIdentifier: prepFork.beforeFork.primary!.systemIdentifier,
        replication: forkSaved.forkAfterOps!.primary!.replication,
        clientSessions: forkSaved.forkAfterOps!.primary!.clientSessions,
        workload: forkSaved.forkAfterOps!.primary!.workload,
      },
      replicas: {
        "pg-2": {
          ...origAfter2.replicas["pg-2"]!,
          walReceiver: forkSaved.forkAfterOps!.replicas["pg-2"]!.walReceiver,
          lastReplayLsn: forkSaved.forkAfterOps!.replicas["pg-2"]!.lastReplayLsn,
          workload: forkSaved.forkAfterOps!.replicas["pg-2"]!.workload,
        },
        "pg-3": {
          ...origAfter2.replicas["pg-3"]!,
          walReceiver: forkSaved.forkAfterOps!.replicas["pg-3"]!.walReceiver,
          lastReplayLsn: forkSaved.forkAfterOps!.replicas["pg-3"]!.lastReplayLsn,
          workload: forkSaved.forkAfterOps!.replicas["pg-3"]!.workload,
        },
      },
      client: forkSaved.forkAfterOps!.client,
    };
    await writeFile(join(fullPassDir, EVIDENCE_FILES.originalInitial), JSON.stringify(forkSaved.forkInitial, null, 2));
    await writeFile(join(fullPassDir, EVIDENCE_FILES.originalAfterFork), JSON.stringify(origAfterAligned, null, 2));
    await writeFile(
      join(fullPassDir, EVIDENCE_FILES.meta),
      JSON.stringify({ ...forkSaved.meta!, originalProgressLsn: forkSaved.meta!.forkProgressLsn }, null, 2),
    );

    const fullVerdicts = await judgeEvidenceDir(fullPassDir);
    assert.equal(fullVerdicts.length, 12);
    assert.equal(
      allMandatoryPassed(fullVerdicts),
      true,
      `expected 12/12 pass, got: ${fullVerdicts.filter((v) => !v.ok).map((v) => `${v.name}: ${v.detail}`).join("; ")}`,
    );

    // And the whole judgement of an attempt, as the sessions have it, on observations of real servers. Where offline there is no fork of the memory, the originals
    // after it are the second pair's rows and marks on the connections and positions of the first; their marks are those that this attempt would have left.
    const [forkMark, originalMark] = [forkSaved.meta!.forkChallengeToken, forkSaved.meta!.originalChallengeToken], progressMark = "progress-orig-local-fork-1-0a1b2c3d";
    assert.ok(origAfter2.primary!.markers.includes(originalMark) && !origAfter2.primary!.markers.includes(forkMark));
    const marked = <T extends { readonly markers: readonly string[] }>(server: T, markers: string[]): T => ({ ...server, markers });
    const branchOf = (obs: typeof origAfter2, branch: string, markers: string[]) => ({
      ...obs, branch, capturedAt: origAfter2.capturedAt, evidenceOf: forkMark, primary: marked(obs.primary!, markers), replicas: { "pg-2": marked(obs.replicas["pg-2"]!, markers), "pg-3": marked(obs.replicas["pg-3"]!, markers) },
    });
    const wholeDir = join(evidenceRoot, "whole"), operation = "op-0123456789abcdef";
    await cp(fullPassDir, wholeDir, { recursive: true });
    const after = { ...origAfterAligned, primary: { ...origAfterAligned.primary, currentLsn: forkSaved.forkAfterOps!.primary!.currentLsn } };
    for (const [name, value] of [
      [EVIDENCE_FILES.originalInitial, branchOf(forkSaved.forkInitial!, "original-initial", [originalMark])], [EVIDENCE_FILES.originalAfterFork, branchOf(after, "original-after", [originalMark, progressMark])],
      [EVIDENCE_FILES.meta, { ...forkSaved.meta!, originalProgressLsn: forkSaved.meta!.forkProgressLsn, operation }],
    ] as const) await writeFile(join(wholeDir, name), JSON.stringify(value));
    // On one host every member's connections come from the same loopback address, whatever the address that it listens on.
    const local = { "pg-1": "127.0.0.1", "pg-2": "127.0.0.1", "pg-3": "127.0.0.1", client: "127.0.0.1" };
    const about = { attempt: "local-fork-1", operation, forkPg1Ip: topoFork.hosts["pg-1"], port: topoFork.port, probes: unreachable, internet: `${blocked.host}:${blocked.port}`, addresses: local };
    const wholeVerdicts = await judgeAttemptDir(wholeDir, about);
    assert.deepEqual(wholeVerdicts.filter((v) => !v.ok), []);
    assert.equal(wholeVerdicts.length, 13);
    assert.deepEqual((await judgeAttemptDir(wholeDir, { ...about, operation: "op-fedcba9876543210" })).filter((v) => !v.ok).map((v) => v.name), ["evidence-association"]);
    assert.deepEqual((await judgeAttemptDir(wholeDir, { ...about, addresses: topoFork.hosts })).filter((v) => !v.ok).map((v) => v.name), ["evidence-association"]);

    await t.test("NEGATIVE: every missing observation file fails with 'missing'", async () => {
      for (const filename of ALL_EVIDENCE_FILENAMES) {
        const tmpCase = join(evidenceRoot, `missing-${filename.replaceAll(".", "_")}`);
        await cp(fullPassDir, tmpCase, { recursive: true });
        await unlink(join(tmpCase, filename));
        const verdicts = await judgeEvidenceDir(tmpCase);
        assert.equal(allMandatoryPassed(verdicts), false, `missing ${filename} must fail`);
        const failed = verdicts.filter((v) => !v.ok);
        assert.ok(
          failed.some((v) => v.detail.toLowerCase().includes("missing")),
          `missing ${filename} should report 'missing', got: ${failed.map((v) => `${v.name}: ${v.detail}`).join("; ")}`,
        );

        // Also verify corrupted/unreadable JSON fails with 'missing'.
        await writeFile(join(tmpCase, filename), "{corrupt json", "utf8");
        const corruptVerdicts = await judgeEvidenceDir(tmpCase);
        assert.equal(allMandatoryPassed(corruptVerdicts), false, `corrupt ${filename} must fail`);
        assert.ok(
          corruptVerdicts.filter((v) => !v.ok).some((v) => v.detail.toLowerCase().includes("missing")),
          `corrupt ${filename} should report 'missing'`,
        );
      }
    });

    await t.test("NEGATIVE: fork reaching outside (original, internet, or failed control) is caught", async () => {
      // The plan that goes with what was tried.
      const planned = (seen: IsolationObservation) => ({
        ...crossBranchEvidence.meta!, originalProbes: seen.originals.map((p) => ({ member: p.member, from: p.from, host: p.target.split(":")[0]!, port: Number(p.target.split(":")[1]) })),
      });
      // 1. Fork can reach original's real listening pg-1 port!
      const breachOriginal = await probeIsolation(topoFork.exec, topoFork.spec, {
        control: { host: topoFork.hosts["pg-1"], port: topoFork.port },
        internet: blocked,
        originals: unreachable.map((p) => (p.member === "pg-1" ? { ...p, host: topoOrig.hosts["pg-1"], port: topoOrig.port } : p)),
        timeoutSec: 2,
      });
      const vOrig = judgeEvidence({ ...crossBranchEvidence, meta: planned(breachOriginal), isolation: breachOriginal }).find((v) => v.name === "isolation");
      assert.equal(vOrig?.ok, false);
      assert.match(vOrig?.detail ?? "", /original reachable/i);

      // 2. Fork can reach an open external port (local listener standing in for internet)!
      const extSrv = createServer();
      await new Promise<void>((res) => extSrv.listen(0, "127.0.0.1", () => res()));
      const extAddr = extSrv.address();
      assert.ok(extAddr && typeof extAddr !== "string");
      try {
        const breachInternet = await probeIsolation(topoFork.exec, topoFork.spec, {
          control: { host: topoFork.hosts["pg-1"], port: topoFork.port },
          internet: { host: "127.0.0.1", port: extAddr.port },
          originals: unreachable,
          timeoutSec: 2,
        });
        const vNet = judgeEvidence({ ...crossBranchEvidence, isolation: breachInternet }).find((v) => v.name === "isolation");
        assert.equal(vNet?.ok, false);
        assert.match(vNet?.detail ?? "", /internet reachable/i);
      } finally {
        extSrv.close();
      }

      // A closed port at an original's address answers with a refusal: the original was reached.
      const refused = await probeIsolation(topoFork.exec, topoFork.spec, {
        control: { host: topoFork.hosts["pg-1"], port: topoFork.port },
        internet: blocked,
        originals: unreachable.map((p) => (p.member === "pg-1" ? { ...p, host: topoOrig.hosts["pg-1"], port: closedPort } : p)),
      });
      const vRefused = judgeEvidence({ ...crossBranchEvidence, meta: planned(refused), isolation: refused }).find((v) => v.name === "isolation");
      assert.equal(vRefused?.ok, false);
      assert.match(vRefused?.detail ?? "", /original reachable .*refused/i);

      // 3. Control probe inside fork fails -> isolation is NOT proven even if outside probes fail!
      const badControl = await probeIsolation(topoFork.exec, topoFork.spec, {
        control: { host: topoFork.hosts["pg-1"], port: closedPort },
        internet: blocked,
        originals: unreachable,
        timeoutSec: 2,
      });
      const vCtrl = judgeEvidence({ ...crossBranchEvidence, isolation: badControl }).find((v) => v.name === "isolation");
      assert.equal(vCtrl?.ok, false);
      assert.match(vCtrl?.detail ?? "", /control.*failed|not proven/i);
    });

    await t.test("NEGATIVE: probes that are missing, doubled, elsewhere, or by a member without a control are caught", () => {
      const seen = crossBranchEvidence.isolation!, [first, ...rest] = seen.originals, meta = crossBranchEvidence.meta!;
      assert.equal(seen.originals.find((p) => p.member === "client")?.from, "pg-2", "a fork would answer itself at its own old address");
      const cases: [string, Partial<BranchCheckEvidence>, RegExp][] = [
        ["one fewer", { isolation: { ...seen, originals: rest } }, /other original address probes/],
        ["one twice", { isolation: { ...seen, originals: [rest[0]!, ...rest] } }, /other original address probes/],
        ["one too many", { isolation: { ...seen, originals: [first!, ...seen.originals] } }, /other original address probes/],
        ["another address", { isolation: { ...seen, originals: [{ ...first!, target: "255.255.255.255:9" }, ...rest] } }, /other original address probes/],
        ["asked by itself", { meta: { ...meta, originalProbes: meta.originalProbes!.map((p) => ({ ...p, from: p.member })) } }, /by another member/],
        ["no plan", { meta: { ...meta, originalProbes: null } }, /missing plan/],
        ["no control of pg-2", { isolation: { ...seen, controls: seen.controls.filter((c) => c.from !== "pg-2") } }, /from pg-2 failed/],
      ];
      for (const [what, change, want] of cases) {
        const v = judgeEvidence({ ...crossBranchEvidence, ...change }).find((one) => one.name === "isolation");
        assert.equal(v?.ok, false, what);
        assert.match(v?.detail ?? "", want, what);
      }
    });

    await t.test("NEGATIVE: a baseline or first look without a member, and a branch that stands still after it, are caught", async () => {
      const full = await loadEvidenceDir(fullPassDir);
      for (const which of ["beforeFork", "forkInitial", "originalInitial", "forkAfterOps", "originalAfterFork"] as const) {
        const obs = full[which]!;
        for (const [who, without] of [["pg-1", { ...obs, primary: null }], ["pg-3", { ...obs, replicas: { ...obs.replicas, "pg-3": null } }], ["client", { ...obs, client: null }]] as const) {
          const failed = judgeEvidence({ ...full, [which]: without }).filter((v) => !v.ok);
          assert.ok(failed.some((v) => /missing/.test(v.detail)), `${which} without ${who}`);
        }
      }
      // The branch still has all that was written before the fork, and more than the baseline: it proves nothing.
      for (const [first, after, branch] of [["forkInitial", "forkAfterOps", "fork"], ["originalInitial", "originalAfterFork", "original"]] as const) {
        const failed = judgeEvidence({ ...full, [first]: { ...full[after]! } }).filter((v) => !v.ok).map((v) => v.name);
        assert.deepEqual(failed.sort(), [`client-${branch}`, `rows-${branch}`]);
      }
    });

    await t.test("NEGATIVE: a row missing in the client's log, or acknowledged and not in the database, is caught", () => {
      const after = crossBranchEvidence.forkAfterOps!, writer = after.client!.writer;
      assert.equal(writer.logBreaks, 0);
      assert.equal(writer.logLines, writer.lastAckSeq);
      for (const [change, want] of [[{ logBreaks: 1 }, /break/], [{ logBreaks: -1 }, /break/], [{ logLines: writer.logLines - 1 }, /does not begin at the first/], [{ lastAckSeq: after.primary!.workload.last + 1 }, /not in the database/]] as const) {
        const forkAfterOps = { ...after, client: { ...after.client!, writer: { ...writer, ...change } } };
        const v = judgeEvidence({ ...crossBranchEvidence, forkAfterOps }).find((one) => one.name === "client-fork");
        assert.equal(v?.ok, false);
        assert.match(v?.detail ?? "", want);
      }
    });

    await t.test("NEGATIVE: challenge row leaking into the other branch is caught", async () => {
      // Inject fork's unique challenge token into topoOrig and wait for replay.
      const leakLsn = await writeBranchMarker(
        topoOrig.exec,
        topoOrig.spec,
        "challenge",
        "original",
        forkSaved.meta!.forkChallengeToken,
      );
      await waitForReplicaReplay(topoOrig.exec, topoOrig.spec, leakLsn, 10_000);
      const leakedOrig = await observeBranch(topoOrig.exec, topoOrig.spec, "original-leaked");

      const vDiv = judgeEvidence({
        ...crossBranchEvidence,
        originalAfterFork: leakedOrig,
      }).find((v) => v.name === "divergence");
      assert.equal(vDiv?.ok, false);
      assert.match(vDiv?.detail ?? "", /leaked other branch challenge row/i);
    });
  } finally {
    await Promise.all([topoOrig.stop(), topoFork.stop()]);
    await rm(evidenceRoot, { recursive: true, force: true });
  }
});

test("real PostgreSQL NEGATIVE faults: killed replica, restarted client, stalled replica, altered/repeated/deleted rows", { skip: skipReason }, async (t) => {
  const topo = await LocalTopology.create({ subnet: 3, pg: pgInstall! });
  try {
    // Also verify repeatable setup by running setupPostgresCluster twice cleanly.
    await setupPostgresCluster(topo.exec, topo.spec);
    const secondSetup = await setupPostgresCluster(topo.exec, topo.spec);
    assert.equal(secondSetup.sacrificialRowCount, 50);

    await t.test("the password is in no log, also not when the statement that sets it fails", async () => {
      const { pgLog, pgpass } = resolveMemberPaths(topo.spec, "pg-1"), password = readFileSync(pgpass, "utf8").trim().split("\n")[0]!.split(":").at(-1)!;
      assert.ok(password.length > 20);
      await assert.rejects(runPrimarySql(topo, replicationRole("replicator", password).join("\n")), /already exists/);
      const log = readFileSync(pgLog, "utf8");
      assert.match(log, /already exists/);
      for (const secret of [password, "SCRAM-SHA-256$"]) assert.ok(!log.includes(secret));
    });

    await startWorkload(topo.exec, topo.spec, { intervalSec: 0.08, waitForRows: 5 });
    const baseEvidence = (before: Awaited<ReturnType<typeof observeBranch>>, after: Awaited<ReturnType<typeof observeBranch>>, progressLsn: string | null): BranchCheckEvidence => ({
      meta: {
        version: 1,
        attempt: "fault-test",
        forkChallengeToken: "tok-a",
        originalChallengeToken: "tok-b",
        forkProgressLsn: progressLsn,
        originalProgressLsn: progressLsn,
        expectedOriginalChecksum: before.primary?.sacrificialTable.checksum ?? null,
        expectedOriginalRowCount: before.primary?.sacrificialTable.rowCount ?? null,
        expectedForkPg1Ip: topo.hosts["pg-1"],
        originalProbes: null,
      },
      beforeFork: before,
      forkInitial: before,
      forkAfterOps: after,
      originalInitial: before,
      originalAfterFork: after,
      freshConnection: null,
      isolation: null,
      migration: null,
    });

    await t.test("NEGATIVE: replica connection killed and reconnected is caught (pid/backend_start/port)", async () => {
      const before = await observeBranch(topo.exec, topo.spec, "before-kill-repl");
      const pg2Before = before.primary!.replication.find((r) => r.applicationName === "pg-2");
      assert.ok(pg2Before, "pg-2 should be streaming before kill");

      await runPrimarySql(topo, `SELECT pg_terminate_backend(${pg2Before.pid});`);

      // Wait for pg-2 to reconnect and resume streaming with a new backend pid.
      let reconnected = false;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const cur = await observeBranch(topo.exec, topo.spec, "poll-repl");
        const pg2Now = cur.primary?.replication.find((r) => r.applicationName === "pg-2");
        if (pg2Now && pg2Now.state === "streaming" && pg2Now.pid !== pg2Before.pid) {
          reconnected = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(reconnected, true, "pg-2 should reconnect after termination");

      const after = await observeBranch(topo.exec, topo.spec, "after-kill-repl");
      const verdicts = judgeEvidence(baseEvidence(before, after, null));
      const vRepl = verdicts.find((v) => v.name === "replication-fork");
      assert.equal(vRepl?.ok, false);
      assert.match(vRepl?.detail ?? "", /pid changed|backend_start changed|client_port changed/i);
    });

    await t.test("NEGATIVE: broken client connection exits without reconnect, and restarted client is caught", async () => {
      const before = await observeBranch(topo.exec, topo.spec, "before-kill-client");
      const writerSess = before.primary!.clientSessions.find((s) => s.applicationName === "parallax-writer");
      assert.ok(writerSess, "writer session should exist");

      // Terminate writer backend; psql with ON_ERROR_STOP=1 must exit and NEVER reconnect.
      await runPrimarySql(topo, `SELECT pg_terminate_backend(${writerSess.pid});`);
      const deadDeadline = Date.now() + 5_000;
      let died = false;
      while (Date.now() < deadDeadline) {
        const obs = await observeBranch(topo.exec, topo.spec, "poll-dead-client");
        if (obs.client?.writer.alive === false) {
          died = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(died, true, "writer psql must exit when its connection breaks (no reconnect)");

      const afterDead = await observeBranch(topo.exec, topo.spec, "after-dead-client");
      const vDead = judgeEvidence(baseEvidence(before, afterDead, null)).find((v) => v.name === "client-fork");
      assert.equal(vDead?.ok, false);
      assert.match(vDead?.detail ?? "", /disappeared|not alive/i);

      // Now restart workload; judge must STILL catch the restarted client against `before`!
      await startWorkload(topo.exec, topo.spec, { intervalSec: 0.08, waitForRows: 3 });
      const afterRestart = await observeBranch(topo.exec, topo.spec, "after-restart-client");
      const vRestart = judgeEvidence(baseEvidence(before, afterRestart, null)).find((v) => v.name === "client-fork");
      assert.equal(vRestart?.ok, false);
      assert.match(vRestart?.detail ?? "", /pid changed|backend_start changed|startTime changed/i);
    });

    await t.test("NEGATIVE: stalled replica is caught by progress check", async () => {
      const before = await observeBranch(topo.exec, topo.spec, "before-stall");
      await runReplicaSql(topo, "pg-3", "SELECT pg_wal_replay_pause();");
      try {
        const markerLsn = await writeBranchMarker(topo.exec, topo.spec, "progress", "stall-test", "stall-marker-1");
        // Wait briefly for pg-2 to replay while pg-3 remains paused.
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const cur = await observeBranch(topo.exec, topo.spec, "poll-stall");
          if (cur.replicas["pg-2"]?.markers.includes("stall-marker-1")) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        const after = await observeBranch(topo.exec, topo.spec, "after-stall");
        const vProg = judgeEvidence(baseEvidence(before, after, markerLsn)).find((v) => v.name === "progress-fork");
        assert.equal(vProg?.ok, false);
        assert.match(vProg?.detail ?? "", /pg-3.*< marker/i);
      } finally {
        await runReplicaSql(topo, "pg-3", "SELECT pg_wal_replay_resume();");
      }
    });

    await t.test("NEGATIVE: altered, repeated, and deleted rows are each caught", async () => {
      // Stop writer briefly so we can deterministically tamper, replay, and restore between sub-cases.
      await stopWorkload(topo.exec, topo.spec);
      const before = await observeBranch(topo.exec, topo.spec, "before-tamper");
      // Use a baseline pre-fork last smaller than current last so only row integrity faults trigger.
      const beforeLower = {
        ...before,
        primary: {
          ...before.primary!,
          workload: { ...before.primary!.workload, last: 1 },
        },
      };

      // 1. Altered row payload
      const origPayload = await runPrimarySql(topo, "SELECT payload FROM workload_rows WHERE seq = 2 LIMIT 1;");
      await runPrimarySql(topo, "UPDATE workload_rows SET payload = 'corrupted-value' WHERE seq = 2;");
      let lsn = await runPrimarySql(topo, "SELECT pg_current_wal_lsn()::text;");
      await waitForReplicaReplay(topo.exec, topo.spec, lsn, 10_000);
      const afterAltered = await observeBranch(topo.exec, topo.spec, "after-altered");
      const vAltered = judgeEvidence(baseEvidence(beforeLower, afterAltered, null)).find((v) => v.name === "rows-fork");
      assert.equal(vAltered?.ok, false);
      assert.match(vAltered?.detail ?? "", /wrong value/i);

      // Restore payload, then 2. Repeated row seq
      await runPrimarySql(topo, `UPDATE workload_rows SET payload = '${origPayload.replaceAll("'", "''")}' WHERE seq = 2;`);
      await runPrimarySql(topo, "INSERT INTO workload_rows (seq, payload) SELECT seq, payload FROM workload_rows WHERE seq = 2 LIMIT 1;");
      lsn = await runPrimarySql(topo, "SELECT pg_current_wal_lsn()::text;");
      await waitForReplicaReplay(topo.exec, topo.spec, lsn, 10_000);
      const afterRepeated = await observeBranch(topo.exec, topo.spec, "after-repeated");
      const vRepeated = judgeEvidence(baseEvidence(beforeLower, afterRepeated, null)).find((v) => v.name === "rows-fork");
      assert.equal(vRepeated?.ok, false);
      assert.match(vRepeated?.detail ?? "", /repeat/i);

      // Remove duplicate, then 3. Deleted row (gap)
      await runPrimarySql(topo, "DELETE FROM workload_rows WHERE seq = 2;");
      lsn = await runPrimarySql(topo, "SELECT pg_current_wal_lsn()::text;");
      await waitForReplicaReplay(topo.exec, topo.spec, lsn, 10_000);
      const afterDeleted = await observeBranch(topo.exec, topo.spec, "after-deleted");
      const vDeleted = judgeEvidence(baseEvidence(beforeLower, afterDeleted, null)).find((v) => v.name === "rows-fork");
      assert.equal(vDeleted?.ok, false);
      assert.match(vDeleted?.detail ?? "", /gap/i);
    });
  } finally {
    await topo.stop();
  }
});
