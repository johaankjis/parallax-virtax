/**
 * Offline unit/integration tests for bench/reliability.ts and bench/report.ts
 * using a simulated Coordinator and Cloud (no Virtax API, no network).
 */
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  Call,
  Cloud,
  Coordinator,
  ForkRequest,
  ForkResult,
  Group,
  Item,
  Journal,
  ReadyFork,
  Rearm,
  RecoverResult,
} from "../cli/src/types.ts";
import {
  CorruptAttemptsError,
  parseAttemptsJsonl,
  readAttemptsFile,
  recordLost,
  runReliability,
  sealed,
  summarizeAttemptsFile,
  type AttemptCheck,
  type ReliabilityChecks,
} from "./reliability.ts";
import { renderReportFromFile } from "./report.ts";

interface SimPlan {
  readonly forkOutcome?: "complete" | "rolled-back" | "attention";
  readonly removalOutcome?: "removed" | "attention";
  readonly rearms?: readonly Rearm[];
  readonly forkErrors?: readonly string[];
  readonly leakItemAfter?: Item;
  readonly checkOk?: boolean;
  readonly skipEvidenceFile?: boolean;
  readonly pausedMs?: number;
  readonly activeMs?: number;
  readonly healthyMs?: number;
  readonly memDuring?: number;
}

function makeSimulatedHarness(planForAttempt: (attempt: number) => SimPlan) {
  let attemptCount = 0;
  let memoryBytes = 256 * 1024 * 1024;
  const baseItems: Item[] = [
    { kind: "network", id: "net-orig", name: "orig", tags: [], labels: {} },
    { kind: "machine", id: "m-pg-1", name: "pg-1", tags: [], labels: {} },
    { kind: "machine", id: "m-pg-2", name: "pg-2", tags: [], labels: {} },
    { kind: "machine", id: "m-pg-3", name: "pg-3", tags: [], labels: {} },
    { kind: "machine", id: "m-client", name: "client", tags: [], labels: {} },
  ];
  const currentItems: Item[] = [...baseItems];
  const removedForks: string[] = [];

  const cloud: Cloud = {
    async version() { return { build: "sim-0.1.19" }; },
    async memoryInUse() { return memoryBytes; },
    async machine() { throw new Error("not used in sim"); },
    async machines() { return []; },
    async networks() { return []; },
    async list() { return [...currentItems]; },
    async item() { throw new Error("not used"); },
    async pause() {},
    async resume() {},
    async capture() { throw new Error("not used"); },
    async pointReady() { throw new Error("not used"); },
    async createNetwork() { return "net-sim"; },
    async copyDisk() { return "disk-sim"; },
    async diskReady() {},
    async prepareFork(fork) { return { fork, from: null }; },
    async createFork() { return "m-sim"; },
    async running() {},
    async stop() {},
    async removeMachine() {},
    async removeDisk() {},
    async removePoint() {},
    async removeNetwork() {},
    async agent() { return new Uint8Array(); },
    async exec() { return { code: 0, stdout: "", stderr: "" }; },
    async close() {},
  };

  const coordinator: Coordinator = {
    async createGroup(name): Promise<Group> {
      return { version: 1, name, network: "net-orig", members: [] };
    },
    async removeGroup() {},
    async fork(request: ForkRequest): Promise<ForkResult> {
      attemptCount += 1;
      const n = attemptCount;
      const plan = planForAttempt(n);
      const outcome = plan.forkOutcome ?? "complete";
      const rearms = plan.rearms ?? [];
      const pausedMs = plan.pausedMs ?? 1200 + n * 10;
      const activeMs = plan.activeMs ?? 1500 + n * 10;
      const healthyMs = plan.healthyMs ?? 3000 + n * 20;

      const readyFork: ReadyFork = {
        operation: `op-${String(n).padStart(16, "0")}`,
        group: request.group,
        fork: request.name,
        network: `net-fork-${n}`,
        members: [
          { name: "pg-1", original: "m-pg-1", fork: `f-pg-1-${n}`, old: "10.64.0.11", new: `10.70.${n}.11`, connections: 4 },
          { name: "pg-2", original: "m-pg-2", fork: `f-pg-2-${n}`, old: "10.64.0.12", new: `10.70.${n}.12`, connections: 1 },
          { name: "pg-3", original: "m-pg-3", fork: `f-pg-3-${n}`, old: "10.64.0.13", new: `10.70.${n}.13`, connections: 1 },
          { name: "client", original: "m-client", fork: `f-client-${n}`, old: "10.64.0.14", new: `10.70.${n}.14`, connections: 2 },
        ],
      };

      const forkItems: Item[] = [
        { kind: "network", id: readyFork.network, name: request.name, tags: [`parallax-${readyFork.operation}`], labels: {} },
        ...readyFork.members.map((m): Item => ({
          kind: "machine",
          id: m.fork,
          name: m.name,
          tags: [`parallax-${readyFork.operation}`],
          labels: {},
        })),
      ];

      let checkPassed = true;
      let checkDetail = "ok";
      if (outcome === "complete" && request.check) {
        currentItems.push(...forkItems);
        memoryBytes = plan.memDuring ?? 384 * 1024 * 1024;
        const call: Call = { signal: new AbortController().signal };
        const res = await request.check(readyFork, call);
        checkPassed = res.ok;
        checkDetail = res.detail;
        memoryBytes = 256 * 1024 * 1024;
        if (!checkPassed) {
          // Coordinator removes fork when check returns ok:false.
          currentItems.splice(baseItems.length);
        }
      }

      const finalOutcome = outcome === "complete" && !checkPassed ? "rolled-back" : outcome;
      return {
        version: 1,
        operation: readyFork.operation,
        group: request.group,
        fork: request.name,
        outcome: finalOutcome,
        reached: finalOutcome === "complete" ? "complete" : "checking",
        cancelled: false,
        errors: finalOutcome === "complete" ? [] : [...(plan.forkErrors ?? []), ...(checkPassed ? [] : [checkDetail])],
        rearms,
        members: readyFork.members,
        timings: {
          total: healthyMs + 500,
          gated: pausedMs + 800,
          paused: pausedMs,
          pausedByMember: { "pg-1": pausedMs, "pg-2": pausedMs, "pg-3": pausedMs, client: pausedMs },
          captured: pausedMs - 200,
          active: activeMs,
          healthy: finalOutcome === "complete" ? healthyMs : null,
        },
        left: [],
      };
    },
    async remove(forkName: string): Promise<RecoverResult> {
      removedForks.push(forkName);
      const n = attemptCount;
      const plan = planForAttempt(n);
      // Remove only this fork's items, preserving any previously leaked item; optionally leak one new item.
      const opTag = `parallax-op-${String(n).padStart(16, "0")}`;
      for (let i = currentItems.length - 1; i >= 0; i--) {
        if (currentItems[i]!.tags.includes(opTag)) {
          currentItems.splice(i, 1);
        }
      }
      if (plan.leakItemAfter) {
        currentItems.push(plan.leakItemAfter);
      }
      const remOutcome = plan.removalOutcome ?? "removed";
      return {
        operation: `op-${String(n).padStart(16, "0")}`,
        before: "complete",
        outcome: remOutcome,
        actions: ["stop", "remove"],
        errors: remOutcome === "removed" ? [] : ["failed to remove disk"],
      };
    },
    async recover(): Promise<readonly RecoverResult[]> { return []; },
    async acknowledge() { throw new Error("not used"); },
    async list(): Promise<readonly Journal[]> { return []; },
    async status() { throw new Error("not used"); },
  };

  const checks: ReliabilityChecks = {
    requiredEvidenceFiles: ["proof.json"],
    async forkCheck(attempt, attemptDir) {
      const plan = planForAttempt(attempt);
      if (!plan.skipEvidenceFile) {
        await writeFile(join(attemptDir, "proof.json"), JSON.stringify({ attempt, ok: true }), "utf8");
      }
      return { ok: true, detail: "fork ok" };
    },
    async afterRemoval(attempt): Promise<readonly AttemptCheck[]> {
      const plan = planForAttempt(attempt);
      const ok = plan.checkOk ?? true;
      return [
        { name: "replication-fork", ok, detail: ok ? "streaming unchanged" : "replica pid changed", mandatory: true },
        { name: "isolation", ok: true, detail: "isolated", mandatory: true },
      ];
    },
  };

  return { cloud, coordinator, checks, removedForks };
}

test("reliability runner: 20 consecutive successes, re-arms counted, and report flags", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "parallax-rel-20-"));
  try {
    const harness = makeSimulatedHarness((n) => ({
      rearms: n === 5
        ? [{ generation: "gen-5a", reason: "connection-opening", states: { "pg-1": { SYN_RECV: 1 } } }]
        : n === 12
          ? [
              { generation: "gen-12a", reason: "connection-opening", states: { "pg-2": { SYN_SENT: 1 } } },
              { generation: "gen-12b", reason: "connection-opening", states: { "pg-2": { SYN_SENT: 1 } } },
            ]
          : [],
    }));

    const result = await runReliability({
      coordinator: harness.coordinator,
      cloud: harness.cloud,
      group: "pg",
      checks: harness.checks,
      outDir,
      required: 20,
      maxAttempts: 30,
      simulated: true,
      handleSigint: false,
    });

    assert.equal(result.stoppedReason, "met");
    assert.equal(result.summary.attempts, 20);
    assert.equal(result.summary.successes, 20);
    assert.equal(result.summary.consecutive, 20);
    assert.equal(result.summary.met, true);
    assert.equal(result.summary.rearms, 3);
    assert.equal(result.summary.resets.length, 0);
    assert.equal(harness.removedForks.length, 20);

    // Recompute summary independently from attempts.jsonl alone.
    const recomputed = await summarizeAttemptsFile(result.attemptsPath, 20);
    assert.deepEqual(recomputed, result.summary);

    // Verify Markdown report includes OFFLINE SIMULATION, nested virtualization line, re-arms, median, worst, all 20 attempts.
    const md = await renderReportFromFile(result.attemptsPath, { required: 20, nestedVirtualization: true });
    assert.match(md, /OFFLINE SIMULATION/);
    assert.match(md, /measured under nested virtualization/i);
    assert.match(md, /gen-5a/);
    assert.match(md, /gen-12b/);
    assert.match(md, /Median \(ms\)/);
    assert.match(md, /Worst \(ms\)/);
    assert.match(md, /\| 20 \|/);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("reliability runner: failure at attempt 19 resets consecutive count to zero and needs 20 more", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "parallax-rel-19-"));
  try {
    const harness = makeSimulatedHarness((n) => (n === 19 ? { checkOk: false } : {}));
    const result = await runReliability({
      coordinator: harness.coordinator,
      cloud: harness.cloud,
      group: "pg",
      checks: harness.checks,
      outDir,
      required: 20,
      maxAttempts: 50,
      simulated: true,
      handleSigint: false,
    });

    assert.equal(result.stoppedReason, "met");
    assert.equal(result.summary.attempts, 39); // 18 pass + 1 fail at #19 + 20 pass (#20..#39)
    assert.equal(result.summary.successes, 38);
    assert.equal(result.summary.consecutive, 20);
    assert.equal(result.summary.met, true);
    assert.equal(result.summary.resets.length, 1);
    assert.equal(result.summary.resets[0]?.attempt, 19);

    const records = await readAttemptsFile(result.attemptsPath);
    assert.equal(records[17]?.consecutive, 18);
    assert.equal(records[18]?.success, false);
    assert.equal(records[18]?.consecutive, 0);
    assert.equal(records[19]?.consecutive, 1);
    assert.equal(records[38]?.consecutive, 20);

    const md = await renderReportFromFile(result.attemptsPath, { required: 20 });
    assert.match(md, /\| 19 \| .*replica pid changed/);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("reliability runner: stops immediately on attention (fork or removal)", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "parallax-rel-attn-"));
  try {
    const harness = makeSimulatedHarness((n) => (n === 3 ? { forkOutcome: "attention", forkErrors: ["pause stuck"] } : {}));
    const result = await runReliability({
      coordinator: harness.coordinator,
      cloud: harness.cloud,
      group: "pg",
      checks: harness.checks,
      outDir,
      required: 20,
      maxAttempts: 20,
      simulated: true,
      handleSigint: false,
    });

    assert.equal(result.stoppedReason, "attention");
    assert.equal(result.summary.attempts, 3);
    assert.equal(result.summary.consecutive, 0);
    assert.equal(result.summary.met, false);
    // Attempt 3 had fork attention so remove was NOT called for attempt 3.
    assert.equal(harness.removedForks.length, 2);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("reliability runner: missing evidence file and changed inventory each cause failure", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "parallax-rel-ev-"));
  try {
    const harness = makeSimulatedHarness((n) => {
      if (n === 1) return { skipEvidenceFile: true };
      if (n === 2) {
        return {
          leakItemAfter: { kind: "disk", id: "disk-leaked-2", name: "leaked", tags: [], labels: {} },
        };
      }
      return {};
    });

    const result = await runReliability({
      coordinator: harness.coordinator,
      cloud: harness.cloud,
      group: "pg",
      checks: harness.checks,
      outDir,
      required: 20,
      maxAttempts: 3,
      simulated: true,
      handleSigint: false,
    });

    assert.equal(result.stoppedReason, "max-attempts");
    const records = await readAttemptsFile(result.attemptsPath);
    assert.equal(records.length, 3);

    // Attempt 1: missing evidence file -> fail.
    assert.equal(records[0]?.success, false);
    assert.match(records[0]?.reasons.join("; ") ?? "", /missing or unreadable evidence file.*proof\.json/i);

    // Attempt 2: leaked disk in inventory -> inventorySame: false, fail.
    assert.equal(records[1]?.success, false);
    assert.equal(records[1]?.inventorySame, false);
    assert.match(records[1]?.reasons.join("; ") ?? "", /inventory changed.*disk:disk-leaked-2/i);

    // Attempt 3: clean -> pass, consecutive=1.
    assert.equal(records[2]?.success, true);
    assert.equal(records[2]?.consecutive, 1);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("reliability runner: stopOnFirstFailure and graceful interrupt after cleanup", async () => {
  const outDir1 = await mkdtemp(join(tmpdir(), "parallax-rel-stop1-"));
  const outDir2 = await mkdtemp(join(tmpdir(), "parallax-rel-int-"));
  try {
    // 1. stopOnFirstFailure stops right after first failure.
    const h1 = makeSimulatedHarness((n) => (n === 2 ? { checkOk: false } : {}));
    const r1 = await runReliability({
      coordinator: h1.coordinator,
      cloud: h1.cloud,
      group: "pg",
      checks: h1.checks,
      outDir: outDir1,
      required: 20,
      maxAttempts: 20,
      stopOnFirstFailure: true,
      simulated: true,
      handleSigint: false,
    });
    assert.equal(r1.stoppedReason, "first-failure");
    assert.equal(r1.summary.attempts, 2);

    // 2. Abort signal during attempt 1 lets attempt 1 finish & clean up before stopping.
    const ac = new AbortController();
    const h2 = makeSimulatedHarness(() => ({}));
    const wrappedChecks: ReliabilityChecks = {
      ...h2.checks,
      async forkCheck(attempt, attemptDir, fork, call) {
        ac.abort(); // Simulate Ctrl-C arriving mid-attempt!
        return h2.checks.forkCheck!(attempt, attemptDir, fork, call);
      },
    };
    const r2 = await runReliability({
      coordinator: h2.coordinator,
      cloud: h2.cloud,
      group: "pg",
      checks: wrappedChecks,
      outDir: outDir2,
      required: 20,
      maxAttempts: 20,
      signal: ac.signal,
      simulated: true,
      handleSigint: false,
    });
    assert.equal(r2.stoppedReason, "interrupted");
    assert.equal(r2.summary.attempts, 1);
    assert.equal(r2.summary.successes, 1);
    // Attempt 1 was cleaned up (removed) before stopping!
    assert.equal(h2.removedForks.length, 1);
  } finally {
    await rm(outDir1, { recursive: true, force: true });
    await rm(outDir2, { recursive: true, force: true });
  }
});

test("attempts.jsonl parser and report reject a damaged or cut last line", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "parallax-rel-cut-"));
  try {
    const harness = makeSimulatedHarness(() => ({}));
    const result = await runReliability({
      coordinator: harness.coordinator,
      cloud: harness.cloud,
      group: "pg",
      checks: harness.checks,
      outDir,
      required: 2,
      maxAttempts: 2,
      simulated: true,
      handleSigint: false,
    });

    // Append a cut/truncated 3rd line to attempts.jsonl.
    await appendFile(result.attemptsPath, '{"version":1,"attempt":3,"startedAt":"2026-12-25T00:00:00Z","fork":', "utf8");

    await assert.rejects(
      () => summarizeAttemptsFile(result.attemptsPath, 20),
      (err: unknown) => err instanceof CorruptAttemptsError && /line 3/i.test(err.message),
    );
    await assert.rejects(
      () => renderReportFromFile(result.attemptsPath, { required: 20 }),
      (err: unknown) => err instanceof CorruptAttemptsError && /line 3/i.test(err.message),
    );

    // Also verify a gap in attempt numbering is caught.
    const goodRaw = await readFile(result.attemptsPath, "utf8");
    const firstLine = goodRaw.split("\n")[0]!;
    const secondObj = JSON.parse(goodRaw.split("\n")[1]!) as { attempt: number };
    const twice = { ...JSON.parse(firstLine), attempt: 2 };
    assert.throws(() => parseAttemptsJsonl(`${firstLine}\n${JSON.stringify(twice)}\n`), /contradicts those before it: 1 in a row, not 2/);
    assert.throws(() => parseAttemptsJsonl(`${firstLine}\n${JSON.stringify(sealed({ ...twice, consecutive: 2 }, JSON.parse(firstLine)))}\n`), /a second time/);
    secondObj.attempt = 4;
    assert.throws(
      () => parseAttemptsJsonl(`${firstLine}\n${JSON.stringify(secondObj)}\n`),
      (err: unknown) => err instanceof CorruptAttemptsError && /expected attempt 2, got 4/i.test(err.message),
    );
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("reliability runner: a coordinator that throws, checks that hang and an unrecorded attempt all count as failures", async () => {
  const run = async (change: (h: ReturnType<typeof makeSimulatedHarness>) => Partial<Parameters<typeof runReliability>[0]>, prepare?: (outDir: string) => Promise<void>) => {
    const outDir = await mkdtemp(join(tmpdir(), "parallax-rel-lost-"));
    try {
      const harness = makeSimulatedHarness(() => ({}));
      await prepare?.(outDir);
      const result = await runReliability({ coordinator: harness.coordinator, cloud: harness.cloud, group: "pg", checks: harness.checks, outDir, required: 2, maxAttempts: 3, simulated: true, ...change(harness) });
      const records = parseAttemptsJsonl(await readFile(join(outDir, "attempts.jsonl"), "utf8"));
      return { result, records };
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  };

  const forkThrew = await run((h) => ({ coordinator: { ...h.coordinator, fork: async () => { throw new Error("journal disk is full"); } } }));
  assert.equal(forkThrew.records.length, 1, "stops, as nobody knows what is left");
  assert.equal(forkThrew.records[0]!.success, false);
  assert.match(JSON.stringify(forkThrew.records[0]!.fork.errors), /journal disk is full/);

  const removeThrew = await run((h) => ({ coordinator: { ...h.coordinator, remove: async () => { throw new Error("lock is lost"); } } }));
  assert.equal(removeThrew.records.length, 1);
  assert.equal(removeThrew.records[0]!.success, false);
  assert.match(JSON.stringify(removeThrew.records[0]!.removal), /lock is lost/);

  const hung = await run((h) => ({ checkTimeoutMs: 50, maxAttempts: 1, checks: { ...h.checks, forkCheck: () => new Promise(() => {}) } }));
  assert.equal(hung.records.length, 1);
  assert.equal(hung.records[0]!.success, false);

  const resumed = await run(() => ({}), async (outDir) => { await mkdir(join(outDir, "attempts", "attempt-0001"), { recursive: true }); });
  assert.deepEqual(resumed.records.map((r) => r.success), [false, true, true]);
  assert.match(resumed.records[0]!.reasons[0]!, /runner ended during this attempt/);
});

test("a line that was cut with its process is kept apart and its attempt counts as failed; a session has an end", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "parallax-rel-torn-"));
  try {
    const h = makeSimulatedHarness(() => ({})), options = { coordinator: h.coordinator, cloud: h.cloud, group: "pg", checks: h.checks, simulated: true, handleSigint: false } as const;
    const { attemptsPath } = await runReliability({ ...options, outDir, required: 3, maxAttempts: 2 });
    const whole = await readFile(attemptsPath, "utf8");
    await writeFile(attemptsPath, whole.slice(0, -40));
    const records = await recordLost(outDir, "pg", "rel", true);
    assert.deepEqual(records.map((r) => r.success), [true, false]);
    assert.deepEqual(await readAttemptsFile(attemptsPath), records);
    assert.equal(await readFile(join(outDir, "attempts.torn"), "utf8"), `${whole.trimEnd().split("\n")[1]!.slice(0, -39)}\n`);

    let ended = false;
    const slow: Coordinator = { ...h.coordinator, fork: (_request, cancel) => new Promise((_, no) => cancel!.addEventListener("abort", () => { ended = true; no(new Error("cancelled")); })) };
    await runReliability({ ...options, coordinator: slow, outDir: join(outDir, "slow"), maxDurationMs: 30, lastAttemptMs: 30 });
    assert.ok(ended);

    // The clock is set back during the first attempt: the time for new ones is over all the same.
    const real = Date.now;
    const setBack: Coordinator = { ...h.coordinator, fork: async (...args) => {
      await new Promise((r) => setTimeout(r, 60));
      Date.now = () => real() - 3_600_000;
      return h.coordinator.fork(...args);
    } };
    try {
      const { summary, stoppedReason } = await runReliability({ ...options, coordinator: setBack, outDir: join(outDir, "clock"), maxDurationMs: 50, required: 5 });
      assert.deepEqual([summary.attempts, stoppedReason], [1, "max-duration"]);
    } finally {
      Date.now = real;
    }
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});
