#!/usr/bin/env node
/**
 * The `parallax` command itself on a live group. The accepted session runner (cli/bench/live.ts) makes the four PostgreSQL machines, removes them and writes the
 * manifest; between that, this forks them with the command, as a person would type it, and has the accepted checks judge each fork.
 *
 *   smoke.ts run COMMIT              two forks by the command, then one by the accepted runner, then everything is removed
 *   smoke.ts stage COMMIT [MINUTES]  one checked fork by the command; then the group stays up for a recording, 30 minutes unless said otherwise and at most 60
 *
 * Changes nothing of the coordinator or the agent: it refuses to run unless both are the accepted ones. Needs the tunnel, and an approval of its own.
 * Exit: 0 passed and everything removed, 1 not passed and everything removed, 2 something is left to look at.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { EXPECTED, preparePostgres, run, type Session } from "../../cli/bench/live.ts";
import { VirtaxCloud, virtaxCloud } from "../../cli/src/cloud.ts";
import { sleep, text, within } from "../../cli/src/scope.ts";
import type { Call, ForkResult, Outcome, ReadyFork } from "../../cli/src/types.ts";
import type { ReliabilityChecks } from "../../bench/reliability.ts";
import { MEMBERS, type MemberName } from "../../demo/postgres/types.ts";

const ROOT = resolve(import.meta.dirname, "../.."), MINUTE = 60_000, GIB = 1024 ** 3;
export const GROUP = "pg", FORK = "try-migration";
/** The owner's rule: with less of the pool free than this, no further fork is begun. */
export const ROOM = 42 * GIB;
/** The Git trees of 6539dd6, the commit of the accepted live sessions. */
export const TREES: Readonly<Record<string, string>> = {
  agent: "d5b032fd6033aec0388f2cb05483bf6c2e839478", bench: "8f886e92b5488072cf4be81c6e143e18404b626c", cli: "3995eb4302a7cc40e06e4440ef791a2d40f4c8b4",
  demo: "69b8e47bd86a4334565b26782cddac9987454f6c", tests: "d93b50fabd3da43db08ad029fb6e8598642fbbaa",
};

export interface Stage {
  readonly directory: string;
  readonly machines: Readonly<Record<MemberName, string>>;
  /** The environment of the command: the cluster's address and its key. Neither is written anywhere or said. */
  readonly access: { readonly endpoint: string; readonly apiKey: string };
  readonly protect: readonly string[];
  readonly checks: ReliabilityChecks;
  readonly forks: number;
  /** Bytes that are free in the pool. */
  readonly free: () => Promise<number>;
  /** What there is on the cluster, to be compared before and after a fork. */
  readonly inventory: () => Promise<string>;
  readonly stop: AbortSignal;
  readonly say: (line: string) => void;
  /** Milliseconds that the group stays up afterwards. */
  readonly hold?: number;
  readonly poll?: number;
}
export const stateOf = (directory: string): string => join(directory, "command");

/** Runs the command and waits until it has ended by itself. It is never killed: one that is killed leaves originals paused. */
export async function parallax({ directory, access, protect, say }: Pick<Stage, "directory" | "access" | "protect" | "say">, ...words: string[]): Promise<{ code: number | null; out: string }> {
  say(`$ parallax ${words.join(" ")}`);
  const began = performance.now(), child = spawn(process.execPath, [join(ROOT, "cli/src/main.ts"), ...words], {
    env: { ...process.env, VIRTAX_API: access.endpoint, VIRTAX_API_KEY: access.apiKey, PARALLAX_STATE: stateOf(directory), PARALLAX_PROTECT: protect.join(",") }, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const code = await new Promise<number | null>((done, failed) => { child.on("close", done); child.on("error", failed); });
  appendFileSync(join(directory, "commands.jsonl"), JSON.stringify({ at: new Date().toISOString(), words, code, ms: Math.round(performance.now() - began), out, err }) + "\n", { mode: 0o600 });
  if (!words.includes("--json")) for (const line of (out + err).trimEnd().split("\n")) say(`  ${line}`);
  return { code, out };
}
async function done(stage: Stage, ...words: string[]): Promise<string> {
  const { code, out } = await parallax(stage, ...words);
  if (code !== 0) throw new Error(`parallax ${words.join(" ")} ended with ${code}`);
  return out;
}

/** One fork by the command, judged by the accepted checks, and removed by the command. */
async function once(stage: Stage, n: number): Promise<void> {
  const { directory, checks, say, stop } = stage, attempt = join(directory, "command-checks", `attempt-${n}`);
  if (stop.aborted) throw new Error("ended before the next fork");
  const free = await stage.free();
  if (free < ROOM) throw new Error(`only ${(free / GIB).toFixed(2)} GiB of the pool are free; no further fork is begun`);
  mkdirSync(attempt, { recursive: true, mode: 0o700 });
  const look = <T>(ms: number, work: (call: Call) => Promise<T>) => within(ms, [stop], work);
  const before = await stage.inventory();
  await look(30_000, async (call) => checks.beforeFork?.(n, attempt, call));
  await done(stage, "fork", GROUP, "--name", FORK);
  const [listed] = JSON.parse(await done(stage, "list", "--json")) as { operation: string }[];
  const result = JSON.parse(readFileSync(join(stateOf(directory), "evidence", listed!.operation, "result.json"), "utf8")) as ForkResult;
  await done(stage, "status", FORK);
  const ready: ReadyFork = { operation: result.operation, group: GROUP, fork: FORK, network: "", members: result.members };
  const seen = await look(90_000, async (call) => checks.forkCheck?.(n, attempt, ready, call));
  if (seen && !seen.ok) throw new Error(`fork ${n}: the checks failed: ${seen.detail}`);
  await done(stage, "remove", FORK);
  const verdicts = await look(60_000, (call) => checks.afterRemoval(n, attempt, result, null, call));
  // The runner of the sessions judges the coordinator's records as well, under this name. That is left to the one fork it makes itself.
  const missing = (checks.requiredChecks ?? []).filter((name) => !verdicts.some((v) => v.name === name)), bad = verdicts.filter((v) => v.mandatory && !v.ok);
  if (missing.length + bad.length > 0) throw new Error(`fork ${n}: ${[...missing.map((name) => `${name} was not judged`), ...bad.map((v) => `${v.name}: ${v.detail}`)].join("; ")}`);
  if ((await stage.inventory()) !== before) throw new Error(`fork ${n}: the inventory is not as before it`);
  writeFileSync(join(attempt, "judged.json"), JSON.stringify({ version: 1, fork: n, timings: result.timings, verdicts }, null, 1) + "\n", { mode: 0o600 });
  say(`fork ${n}: ${verdicts.length} checks passed, removed, inventory as before; originals paused ${result.timings.paused} ms, active after ${result.timings.active} ms`);
}

/** Whatever the command has left: originals are made to run, forks are removed. Not cut short by `stop`. Throws if something needs a person. */
export async function settle(stage: Pick<Stage, "directory" | "access" | "protect" | "say">): Promise<void> {
  const left = async () => JSON.parse((await parallax(stage, "list", "--json")).out || "null") as { fork: string; outcome: Outcome }[] | null;
  let forks = await left();
  // Nobody but this session has these four machines, so a pause that is found is its own.
  if (forks?.some((f) => f.outcome !== "complete")) await parallax(stage, "recover", "--exclusive");
  for (const f of (forks = await left()) ?? []) if (f.outcome === "complete") await parallax(stage, "remove", f.fork);
  forks = await left();
  if (forks === null || forks.length > 0) throw new Error(`LOOK HERE FIRST: ${forks === null ? "the forks of the command cannot be listed" : forks.map((f) => `fork ${f.fork} is ${f.outcome}`).join(", ")}. PARALLAX_STATE=${stateOf(stage.directory)} parallax recover --exclusive`);
}

/** The group stays up until `finish` is in the directory, the time is over, or `stop`. Says so once if no further fork may be made. */
async function hold({ directory, free, stop, say, hold: time = 0, poll = 5000 }: Stage): Promise<void> {
  const until = performance.now() + time, finish = join(directory, "finish");
  say(`READY for ${Math.round(time / MINUTE)} minutes. In the recording terminal:  source ${join(ROOT, "showcase/live/terminal.sh")} ${directory}`);
  say(`When the recording is over:  touch ${finish}`);
  let room = true;
  while (!stop.aborted && performance.now() < until && !existsSync(finish)) {
    const now = await free().catch(() => undefined);
    if (room && now !== undefined && now < ROOM) say(`STOP: only ${(now / GIB).toFixed(2)} GiB of the pool are free. Make no further fork`);
    room = now === undefined ? room : now >= ROOM;
    await sleep(poll, stop);
  }
  say(existsSync(finish) ? "finished" : stop.aborted ? "ended early" : "the time is over");
}

export async function command(stage: Stage): Promise<void> {
  const machines = MEMBERS.map((name) => `${name}=${stage.machines[name]}`).join(",");
  try {
    await done(stage, "group", "create", GROUP, "--machines", machines);
    for (let n = 1; n <= stage.forks; n += 1) await once(stage, n);
    if (stage.hold) await hold(stage);
  } finally {
    await settle(stage);
  }
  await done(stage, "group", "remove", GROUP);
  if (stage.stop.aborted) throw new Error("ended early");
  if ((await stage.free()) < ROOM) throw new Error("too little of the pool is free for the last fork");
}

// ---------------------------------------------------------------- command line

export function accepted(root: string, commit: string, trees = TREES): void {
  const git = (...words: string[]) => execFileSync("git", ["-C", root, ...words], { encoding: "utf8" }).trim();
  if (git("rev-parse", "HEAD") !== commit) throw new Error(`this is commit ${git("rev-parse", "HEAD")}, not the approved ${commit}`);
  if (git("status", "--porcelain")) throw new Error("the working tree is not clean");
  for (const [name, tree] of Object.entries(trees)) if (git("rev-parse", `HEAD:${name}`) !== tree) throw new Error(`${name}/ is not that of the accepted commit`);
}

async function main([mode, commit, minutes = "30", ...more]: string[]): Promise<number> {
  const time = Number(minutes);
  if ((mode !== "run" && mode !== "stage") || !commit || more.length > 0 || !(time >= 1 && time <= 60) || (mode === "run" && process.argv.length > 4)) {
    process.stderr.write("smoke.ts run COMMIT | stage COMMIT [MINUTES]\n");
    return 64;
  }
  process.umask(0o077);
  accepted(ROOT, commit);
  const sdk = (JSON.parse(readFileSync(join(ROOT, "cli/node_modules/virtax/package.json"), "utf8")) as { version: string }).version;
  if (sdk !== "0.1.19") throw new Error(`the SDK is ${sdk}, not 0.1.19`);
  const directory = join(process.env["PARALLAX_EVIDENCE"] || join(homedir(), "parallax-evidence"), `showcase-${mode}-${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}`);
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(join(directory, "versions.json"), JSON.stringify({ commit, sdk, node: process.version, trees: TREES }, null, 1) + "\n");
  const say = (line: string) => process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${line}\n`), cancel = new AbortController();
  say(`evidence: ${directory}`);
  // Of Ctrl-C the command hears too, and puts the originals right itself; this waits for it.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {
    say("ending; the originals are put right and everything is removed first");
    cancel.abort();
  });
  const access = { endpoint: process.env["VIRTAX_API"] || "127.0.0.1", apiKey: process.env["VIRTAX_API_KEY"] || readFileSync(join(homedir(), ".config/parallax/virtax-api-key"), "utf8").trim() };
  const cloud = (await virtaxCloud(access)) as VirtaxCloud, protect = EXPECTED.inventory.map((i) => i.slice(i.indexOf(":") + 1));
  // The one attempt of the accepted runner comes last: the group still forks, and passes all 14 checks, after what the command has done to it.
  const session: Session = { name: mode === "run" ? "Y" : "Z", required: 1, maxAttempts: 1, stopOnFirstFailure: true, setup: (mode === "run" ? 20 : 20 + time) * MINUTE, attempts: 8 * MINUTE };
  try {
    return await run({
      cloud, directory, expected: EXPECTED, session, say, cancel: cancel.signal,
      prepare: async (_, machines, stop) => {
        const checks = await preparePostgres(cloud, machines, stop);
        await command({
          directory, machines, access, protect, checks, say, stop, forks: mode === "run" ? 2 : 1, ...(mode === "stage" ? { hold: time * MINUTE } : {}),
          free: () => within(10_000, [], async () => Number((await cloud.client.node.list({ kind: "worker" }))[0]?.poolFree ?? 0)),
          inventory: () => within(30_000, [], async (call) => (await cloud.list(call)).map((i) => `${i.kind}:${i.id}`).sort().join()),
        });
        return checks;
      },
    });
  } finally {
    await cloud.close().catch(() => {});
  }
}

if (import.meta.main) {
  const status = await main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`smoke.ts: ${text(error)}\n`);
    return 1;
  });
  await Promise.all([process.stdout, process.stderr].map((stream) => new Promise((ended) => stream.write("", ended))));
  process.exit(status);
}
