// The whole harness: each sweep split over processes, at most 8 at once, and a check that the shards cover every case.
//   node test/harness/run.ts          (PARALLAX_COORDINATOR, PARALLAX_CLOUD as for the tests)
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SWEEPS: Record<string, { shards: number; names: string[] }> = {
  "cancel.test.ts": { shards: 6, names: ["cancel"] },
  "death.test.ts": { shards: 8, names: ["death fork", "death remove", "death recovery", "two recoveries"] },
  "faults.test.ts": { shards: 8, names: ["fork faults", "exclusive faults", "removal faults"] },
  "tampering.test.ts": { shards: 4, names: ["tampering", "tampering re-armed"] },
  "storage.test.ts": { shards: 8, names: ["storage", "storage and death", "late resume and death", "takeover storage", "beside another"] },
};
const AT_ONCE = 8;
const LONGEST = 600_000;

interface Line { name: string; part: number; parts: number; total: number; ran: number; failed: number; stood?: number }
const here = import.meta.dirname;
const cases = mkdtempSync(join(tmpdir(), `parallax-cases-${process.pid}-`));
const files = readdirSync(here).filter((n) => n.endsWith(".test.ts")).sort();
const jobs = files.flatMap((file) => Array.from({ length: SWEEPS[file]?.shards ?? 1 }, (_, part) => ({ file, part, parts: SWEEPS[file]?.shards ?? 1 })))
  // The long ones first.
  .sort((a, b) => b.parts - a.parts);
const problems: string[] = [];
const lines = new Map<string, Line[]>();
const count = { pass: 0, fail: 0, skipped: 0 };
const begun = performance.now();

function run(job: (typeof jobs)[number]): Promise<void> {
  const label = `${job.file} ${job.part}/${job.parts}`;
  const started = performance.now();
  const child = spawn(process.execPath, ["--test", "--test-reporter=spec", join(here, job.file)], {
    env: { ...process.env, PARALLAX_PART: `${job.part}/${job.parts}`, PARALLAX_CASES: cases, NODE_TEST_CONTEXT: undefined },
    stdio: ["ignore", "pipe", "pipe"], timeout: LONGEST,
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text: string) => { output += text; });
  return new Promise((resolve) => child.on("close", (code, signal) => {
    for (const [, json] of output.matchAll(/^SWEEP (\{.*\})$/gm)) {
      const line = JSON.parse(json!) as Line;
      lines.set(line.name, [...(lines.get(line.name) ?? []), line]);
    }
    for (const key of ["pass", "fail", "skipped"] as const) count[key] += Number(output.match(new RegExp(`ℹ ${key} (\\d+)`))?.[1] ?? 0);
    const result = /ℹ tests [1-9]/.test(output);
    console.log(`${code === 0 && result ? "ok  " : "FAIL"} ${label}  ${((performance.now() - started) / 1000).toFixed(1)} s`);
    if (code !== 0 || !result) problems.push(`${label} ended with ${signal ?? code}${result ? "" : ", with no result"}\n${output.split("\n").slice(-60).join("\n").slice(-6000)}`);
    resolve();
  }));
}

let next = 0;
await Promise.all(Array.from({ length: AT_ONCE }, async () => { while (next < jobs.length) await run(jobs[next++]!); }));
rmSync(cases, { recursive: true, force: true });

for (const [file, { shards, names }] of Object.entries(SWEEPS)) {
  for (const name of names) {
    const got = lines.get(name) ?? [];
    const parts = new Set(got.map((l) => l.part));
    const totals = [...new Set(got.map((l) => l.total))];
    const ran = got.reduce((sum, l) => sum + l.ran, 0);
    const failed = got.reduce((sum, l) => sum + l.failed, 0);
    const whole = got.length === shards && parts.size === shards && got.every((l) => l.parts === shards) && totals.length === 1 && totals[0]! > 0 && ran === totals[0];
    // The time limits of the tests go by the clock: a shard that stood still for long may fail for that alone.
    const stood = Math.max(0, ...got.map((l) => l.stood ?? 0));
    console.log(`sweep ${name} (${file}): ${ran} of ${totals.join("/") || "?"} cases in ${got.length} of ${shards} shards, ${failed} failed${stood > 0 ? `; a shard stood still for up to ${stood} ms` : ""}`);
    if (!whole) problems.push(`sweep ${name}: the shards do not cover every case`);
    if (failed) problems.push(`sweep ${name}: ${failed} cases failed`);
  }
}
console.log(`tests: ${count.pass} passed, ${count.fail} failed, ${count.skipped} skipped (in other shards); ${((performance.now() - begun) / 1000).toFixed(1)} s`);
for (const problem of problems) console.log(`\n${problem}`);
process.exitCode = problems.length ? 1 : 0;
