// The record of a session's attempts, and the evidence behind it, changed after it was written: nothing of it counts any more, neither at the end of the
// session nor for whoever counts from the files later.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CorruptAttemptsError, parseAttemptsJsonl, recheck, runReliability, sealed, type AttemptRecord, type Recheck, type ReliabilityChecks } from "../../../bench/reliability.ts";
import { load, once, Rig } from "../fake/support.ts";

type Any = any; // eslint-disable-line -- what is changed here has no right type any more
const make = await load();
const judge = async (_n: number, directory: string) => [{ name: "app", ok: readFileSync(join(directory, "proof.json"), "utf8") === '{"rows":3}', detail: "the application's rows", mandatory: true }];
const checks: ReliabilityChecks = {
  requiredChecks: ["app"], requiredEvidenceFiles: ["proof.json"], judge,
  forkCheck: async (_n, directory) => { writeFileSync(join(directory, "proof.json"), '{"rows":3}'); return { ok: true, detail: "fine" }; },
  afterRemoval: (n, directory) => judge(n, directory),
};

/** Two attempts that passed, the first re-armed once. */
async function session(change: (rig: Rig) => Partial<ReliabilityChecks> = () => ({})) {
  const rig = await Rig.group(make), base = mkdtempSync(join(tmpdir(), "parallax-attempts-")), outDir = join(base, "out");
  // What an agent leaves out is found once, at its arming, and said the same at its release: it goes by the arming, not by how often it is asked.
  rig.cluster.agents = { bravo: { opening: (arm) => (arm === 1 ? { SYN_SENT: 1 } : {}) } };
  const result = await runReliability({ coordinator: rig.coordinator(), cloud: rig.cluster, group: "shop", required: 2, maxAttempts: 2, handleSigint: false, outDir, coordinatorState: rig.state, checks: { ...checks, ...change(rig) } });
  return { rig, base, outDir, result, all: { outDir, coordinatorState: rig.state, checks, records: result.records, alone: true } satisfies Recheck };
}

test("a session's evidence is judged once more: what was changed, taken away or added since is found", once, async () => {
  const { rig, base, outDir, result, all } = await session();
  try {
    assert.equal(result.summary.met, true, JSON.stringify(result.summary));
    assert.equal(result.records[0]!.fork.rearms.length, 1);
    assert.deepEqual(await recheck(all), []);
    const { records: _records, ...later } = all;
    assert.deepEqual(await recheck(later), [], "and by a process that knows only the files");

    const files = (folder: string) => readdirSync(folder, { recursive: true }).map((name) => join(folder, String(name))).filter((path) => statSync(path).isFile());
    const evidence = [...files(join(outDir, "attempts")), ...files(join(rig.state, "evidence")), ...files(join(rig.state, "operations"))];
    assert.ok(evidence.length >= 2 * 6, evidence.join());
    for (const path of evidence) {
      const was = readFileSync(path);
      rmSync(path);
      assert.match((await recheck(later)).join("\n"), /is gone since it was recorded/, path);
      writeFileSync(path, Buffer.concat([was, Buffer.from("\n")])); // no reader of it would mind
      assert.match((await recheck(later)).join("\n"), /was changed since it was recorded/, path);
      writeFileSync(path, was);
    }
    assert.deepEqual(await recheck(later), []);
    const added = async (path: string, found: RegExp) => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "{}");
      assert.match((await recheck(later)).join("\n"), found, path);
      rmSync(path);
    };
    await added(join(outDir, "attempts/attempt-0001/another.json"), /another\.json was added/);
    await added(join(rig.state, "evidence", result.records[0]!.fork.operation, "another.json"), /another\.json was added/);
    await added(join(rig.state, "operations/op-ffffffffffffffff.json"), /of these operations there is no attempt: op-ffffffffffffffff/);
    await added(join(outDir, "attempts/attempt-0003/meta.json"), /there is no record: attempt-0003/);
    rmSync(join(outDir, "attempts/attempt-0003"), { recursive: true });

    // Evidence that is replaced together with its digest, and the seals: it is judged, not only compared.
    const lines = result.records.map((r) => structuredClone(r) as Any), proof = join(outDir, "attempts/attempt-0002/proof.json");
    writeFileSync(proof, '{"rows":2}');
    const { createHash } = await import("node:crypto");
    lines[1].files["attempts/attempt-0002/proof.json"] = createHash("sha256").update('{"rows":2}').digest("hex");
    lines[1] = sealed(lines[1], lines[0]);
    writeFileSync(result.attemptsPath, lines.map((r) => JSON.stringify(r) + "\n").join(""));
    assert.match((await recheck(later)).join("\n"), /^attempt 2: check app: the application's rows$/);
    assert.match((await recheck(all)).join("\n"), /attempts\.jsonl is not what was written into it/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("evidence that is gone before the end of the session keeps the goal from being met", once, async () => {
  const { base, result } = await session(({ state }) => ({ beforeFork: async (n) => { if (n === 2) rmSync(join(state, "evidence", readdirSync(join(state, "evidence"))[0]!, "result.json")); } }));
  rmSync(base, { recursive: true, force: true });
  assert.deepEqual([result.stoppedReason, result.summary.consecutive, result.summary.met], ["met", 2, false]);
  assert.match(result.summary.problems!.join(), /attempt 1: coordinator\/evidence\/op-[0-9a-f]{16}\/result\.json is gone/);
});

test("an attempt without the note of its operation is no success", once, async () => {
  const { base, result } = await session(() => ({ afterRemoval: async (n, directory) => { if (n === 1) rmSync(join(directory, "operation.json")); return judge(n, directory); } }));
  rmSync(base, { recursive: true, force: true });
  assert.deepEqual([result.summary.successes, result.summary.met], [1, false]);
  assert.match(result.records[0]!.reasons.join(), /missing or unreadable operation\.json/);
});

test("no field of a recorded attempt can be changed without being found, also with new seals where the record contradicts itself", once, async () => {
  const { base, result } = await session();
  rmSync(base, { recursive: true, force: true });
  const { records } = result, text = (lines: readonly unknown[]) => lines.map((r) => JSON.stringify(r) + "\n").join("");
  assert.deepEqual(parseAttemptsJsonl(text(records)), JSON.parse(JSON.stringify(records)));
  let tried = 0;
  const refused = (lines: readonly unknown[], what: string, found?: RegExp) => {
    tried += 1;
    assert.throws(() => parseAttemptsJsonl(text(lines)), (error: unknown) => error instanceof CorruptAttemptsError && (found === undefined || found.test(error.message)), what);
  };
  const walk = (value: Any, path: (string | number)[], n: number) => {
    const change = (work: (parent: Any, key: string | number) => void) => {
      const lines = structuredClone(records) as Any[];
      work(path.slice(0, -1).reduce((o: Any, k) => o[k], lines[n]), path.at(-1)!);
      return lines;
    };
    if (path.length > 0) {
      refused(change((parent, key) => { if (Array.isArray(parent)) parent.splice(key as number, 1); else delete parent[key]; }), `${n} ${path.join(".")} gone`);
      refused(change((parent, key) => { parent[key] = typeof value === "number" ? value + 1 : typeof value === "string" ? `${value}x` : typeof value === "boolean" ? !value : value === null ? 1 : null; }), `${n} ${path.join(".")} changed`);
    }
    if (value !== null && typeof value === "object") for (const key of Object.keys(value)) walk(value[key], [...path, Array.isArray(value) ? Number(key) : key], n);
  };
  records.forEach((r, n) => walk(r, [], n));
  assert.ok(tried > 300, String(tried));
  refused([records[1]], "the first left out");
  refused([records[1], records[0]], "exchanged");

  // Whoever makes the seals anew: a success that says something else besides is none.
  const [first, second] = records as readonly [AttemptRecord, AttemptRecord];
  const again = (change: (r: Any) => void, what: string, found: RegExp) => {
    const r = structuredClone(first) as Any;
    change(r);
    const one = sealed(r, undefined);
    refused([one, sealed(second, one)], what, found);
  };
  const itself = /contradicts itself/;
  again((r) => { r.fork.cancelled = true; }, "cancelled", itself);
  again((r) => { r.fork.errors = ["EIO"]; }, "an error of the fork", itself);
  again((r) => { r.fork.left = [{ kind: "machine", id: "mch_27", key: "machine-alpha", state: "made" }]; }, "something left", /contradicts itself|damaged/);
  again((r) => { r.fork.doubts = ["the pause of alpha: no answer"]; }, "a doubt of the fork", /contradicts itself|damaged/);
  again((r) => { r.removal.errors = ["EIO"]; }, "an error of the removal", itself);
  again((r) => { r.removal.doubts = ["still paused"]; }, "a doubt of the removal", itself);
  again((r) => { r.removal.outcome = "attention"; }, "a removal that needs attention", itself);
  again((r) => { r.removal.operation = "op-0000000000000000"; }, "the removal of another", itself);
  again((r) => { r.removal = null; }, "no removal", itself);
  again((r) => { r.inventorySame = false; }, "another inventory", itself);
  again((r) => { r.reasons = ["no"]; }, "a reason", itself);
  again((r) => { r.unaccounted = "no journal"; }, "re-arms that are not known", itself);
  again((r) => { delete r.requiredChecks; r.checks = r.checks.filter((c: Any) => c.name !== "app"); }, "no list of checks", /damaged/);
  again((r) => { r.checks = r.checks.filter((c: Any) => c.name !== "app"); }, "a check left out", itself);
  again((r) => { r.requiredChecks = ["app"]; r.checks = r.checks.filter((c: Any) => c.name === "app"); }, "without the coordinator's", itself);
  again((r) => { r.requiredChecks = []; r.checks = []; }, "no checks at all", itself);
  again((r) => { r.checks[0].ok = false; }, "a check that failed", itself);
  again((r) => { r.fork.rearms = [...r.fork.rearms, ...r.fork.rearms, ...r.fork.rearms, ...r.fork.rearms]; }, "more re-arms than there can be", itself);
  again((r) => { r.fork.rearms[0].generation = "op-0000000000000000-1"; }, "a re-arm of another", itself);
  again((r) => { r.fork.timings.captured = null; }, "never captured", itself);
  again((r) => { r.success = false; }, "a failure without a reason", itself);
  again((r) => { r.consecutive = 7; }, "more in a row than there were", /contradicts those before it/);
});

test("re-arms that are invented or left out in the record are found by the coordinator's own records", once, async () => {
  const { rig, base, outDir, result, all } = await session();
  try {
    const { records: _records, ...later } = all, path = join(outDir, "attempts.jsonl"), [first, second] = result.records as readonly [AttemptRecord, AttemptRecord];
    for (const rearms of [[], [...first.fork.rearms, { ...first.fork.rearms[0]!, generation: `${first.fork.operation}-2` }]]) {
      const one = sealed({ ...first, fork: { ...first.fork, rearms } }, undefined);
      writeFileSync(path, [one, sealed(second, one)].map((r) => JSON.stringify(r) + "\n").join(""));
      assert.match((await recheck(later)).join("\n"), /attempt 1: coordinator-evidence: /);
    }
    // The evidence of the second attempt in the place of the first's.
    writeFileSync(path, result.records.map((r) => JSON.stringify(r) + "\n").join(""));
    cpSync(join(outDir, "attempts/attempt-0002"), join(outDir, "attempts/attempt-0001"), { recursive: true });
    assert.match((await recheck(later)).join("\n"), /attempt 1: coordinator-evidence: operation\.json is not that of this attempt/);
    assert.ok(readdirSync(rig.state).length > 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
