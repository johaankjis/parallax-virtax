/**
 * Renders a Markdown reliability report from attempts.jsonl alone.
 */
import {
  readAttemptsFile,
  summarizeAttempts,
  type AttemptRecord,
} from "./reliability.ts";

export interface ReportOptions {
  readonly title?: string;
  readonly required?: number;
  /** When true, states that all figures were measured under nested virtualization. */
  readonly nestedVirtualization?: boolean;
  /** Explicit override; also inferred automatically if any record has simulated: true. */
  readonly simulated?: boolean;
  /** What was wrong with the evidence when all of it was judged once more. */
  readonly problems?: readonly string[];
}

function fmtNum(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function fmtBytesMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function medianWorst(values: readonly number[]): { readonly median: number | null; readonly worst: number | null } {
  if (values.length === 0) return { median: null, worst: null };
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return { median, worst: sorted[sorted.length - 1]! };
}

function escCell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

export function renderReport(records: readonly AttemptRecord[], options?: ReportOptions): string {
  const required = options?.required ?? 20;
  const summary = summarizeAttempts(records, required, options?.problems);
  const isSimulated = Boolean(options?.simulated || summary.simulated);
  const lines: string[] = [];

  lines.push(`# ${options?.title ?? "Parallax Reliability Report"}`);
  lines.push("");

  if (isSimulated) {
    lines.push("> **OFFLINE SIMULATION** — produced against a simulated coordinator/cluster, not live Virtax hardware.");
    lines.push("");
  }

  if (options?.nestedVirtualization) {
    lines.push("All figures were measured under nested virtualization.");
    lines.push("");
  }

  lines.push("## Summary");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("|---|---|");
  lines.push(`| Attempts | ${summary.attempts} |`);
  lines.push(`| Successes | ${summary.successes} |`);
  lines.push(`| Final consecutive successes | ${summary.consecutive} / ${summary.required} |`);
  lines.push(`| Target met | ${summary.met ? "YES" : "NO"} |`);
  lines.push(`| Re-arms | ${summary.rearms}${summary.unaccounted.length > 0 ? `, and not known for attempt ${summary.unaccounted.join(", ")}` : ""} |`);
  lines.push(`| Resets | ${summary.resets.length} |`);
  lines.push("");

  if (summary.problems) lines.push("## Problems with the evidence at the end", "", ...summary.problems.map((problem) => `- ${escCell(problem)}`), "");
  lines.push("## Timings (ms)");
  lines.push("");
  lines.push("| Phase | Samples | Median (ms) | Worst (ms) |");
  lines.push("|---|---:|---:|---:|");
  for (const name of ["total", "gated", "paused", "captured", "active", "healthy"]) {
    const stat = summary.timings[name];
    if (!stat) continue;
    lines.push(`| ${name} | ${stat.values.length} | ${fmtNum(stat.median)} | ${fmtNum(stat.worst)} |`);
  }
  lines.push("");

  const memSamples = records.filter((r) => r.memory !== null).map((r) => r.memory!);
  if (memSamples.length > 0) {
    const beforeStats = medianWorst(memSamples.map((m) => m.before));
    const duringStats = medianWorst(memSamples.map((m) => m.during));
    const deltaStats = medianWorst(memSamples.map((m) => m.during - m.before));
    lines.push("## Worker Memory");
    lines.push("");
    lines.push("| Metric | Median | Worst |");
    lines.push("|---|---:|---:|");
    lines.push(`| Before fork | ${beforeStats.median !== null ? fmtBytesMiB(beforeStats.median) : "—"} | ${beforeStats.worst !== null ? fmtBytesMiB(beforeStats.worst) : "—"} |`);
    lines.push(`| During fork | ${duringStats.median !== null ? fmtBytesMiB(duringStats.median) : "—"} | ${duringStats.worst !== null ? fmtBytesMiB(duringStats.worst) : "—"} |`);
    lines.push(`| Extra per fork (delta) | ${deltaStats.median !== null ? fmtBytesMiB(deltaStats.median) : "—"} | ${deltaStats.worst !== null ? fmtBytesMiB(deltaStats.worst) : "—"} |`);
    lines.push("");
  }

  lines.push("## Re-arms");
  lines.push("");
  const rearmRows: string[] = [];
  for (const r of records) {
    for (const rearm of r.fork.rearms) {
      rearmRows.push(
        `| ${r.attempt} | ${escCell(rearm.generation)} | ${escCell(rearm.reason)} | ${escCell(JSON.stringify(rearm.states))} |`,
      );
    }
  }
  if (rearmRows.length === 0) {
    lines.push("None.");
  } else {
    lines.push("| Attempt | Generation | Reason | States |");
    lines.push("|---:|---|---|---|");
    lines.push(...rearmRows);
  }
  lines.push("");

  lines.push("## Resets");
  lines.push("");
  if (summary.resets.length === 0) {
    lines.push("None.");
  } else {
    lines.push("| Attempt | Reasons |");
    lines.push("|---:|---|");
    for (const reset of summary.resets) {
      lines.push(`| ${reset.attempt} | ${escCell(reset.reasons.join("; ") || "failed")} |`);
    }
  }
  lines.push("");

  lines.push("## Attempts");
  lines.push("");
  lines.push("| # | Started | Fork | Reached | Re-arms | Paused (ms) | Active (ms) | Healthy (ms) | Removal | Inventory | Checks | Consecutive | Result | Reasons |");
  lines.push("|---:|---|---|---|---:|---:|---:|---:|---|---|---|---:|---|---|");
  for (const r of records) {
    const passed = r.checks.filter((c) => c.ok).length;
    const total = r.checks.length;
    lines.push(
      `| ${r.attempt} | ${escCell(r.startedAt)} | ${escCell(r.fork.outcome)} | ${escCell(r.fork.reached)} | ${r.fork.rearms.length} | ${fmtNum(r.fork.timings.paused)} | ${fmtNum(r.fork.timings.active)} | ${fmtNum(r.fork.timings.healthy)} | ${escCell(r.removal?.outcome ?? "—")} | ${r.inventorySame ? "same" : "CHANGED"} | ${passed}/${total} | ${r.consecutive} | ${r.success ? "PASS" : "FAIL"} | ${escCell(r.reasons.join("; "))} |`,
    );
  }
  lines.push("");

  return lines.join("\n");
}

export async function renderReportFromFile(attemptsPath: string, options?: ReportOptions): Promise<string> {
  const records = await readAttemptsFile(attemptsPath);
  return renderReport(records, options);
}
