#!/usr/bin/env node
/** The command line. docs/coordinator-contract.md has the commands and exit codes. */
import { parseArgs } from "node:util";
import { virtaxCloud } from "./cloud.ts";
import { HINT, coordinator } from "./coordinator.ts";
import { text } from "./scope.ts";
import { stateDirectory } from "./store.ts";
import { CloudError, UsageError, type Cloud, type Coordinator, type ForkResult, type Outcome, type RecoverResult } from "./types.ts";

const USAGE = `parallax group create NAME --machines MEMBER=MACHINE,...
parallax group remove NAME
parallax fork GROUP --name FORK [--exclusive] [--adopt]
parallax list
parallax status FORK
parallax remove FORK [--adopt]
parallax recover [--take-over] [--exclusive] [--adopt]
parallax acknowledge FORK [REPORT] [--exclusive] [--adopt]

--json prints one JSON document. The cluster is VIRTAX_API and VIRTAX_API_KEY. State is kept in
PARALLAX_STATE or ~/.local/state/parallax. PARALLAX_PROTECT lists machine IDs that are never touched.
recover puts right what an unfinished fork left, as often as it is run. Two things it cannot know. A request
that had no answer may still arrive later. And a pause has no name on it: only the fork that paused an
original resumes it, itself and once; once more only if the cluster clearly refused, never after a resume
without an answer. If that fork was killed, or could not write its records, recover
reports the originals that are paused and leaves them; --exclusive resumes them. A fork with either stays
unfinished, and its group takes no other fork, until acknowledge closes it. If an original is paused,
that needs the REPORT which was shown with it. From then on parallax leaves its originals alone.
--exclusive: nobody else pauses or resumes the machines of this group. Then an original that is paused
while the fork may have asked for that is resumed. Only say so if you know.
--adopt: whatever has a fork's marks was made by that fork. Then the one thing that has the marks of a
request without an answer is removed; otherwise it is reported and left. Only say so if you know.
--take-over: a parallax process that cannot be looked up from here (another container, before a restart)
has ended. Only say so if you know.
Exit status: 0 done, 1 failed and rolled back, 2 needs attention (FAILED: run parallax recover again;
NOT KNOWN: look at the originals, then parallax acknowledge FORK), 64 wrong use.`;

const say = (line: string) => process.stderr.write(line + "\n");
const code = (outcomes: readonly Outcome[]): number => (outcomes.includes("attention") ? 2 : 0);

function machines(list: string | undefined): Record<string, string> {
  if (!list) throw new UsageError("--machines MEMBER=MACHINE,... is needed");
  const found: Record<string, string> = {};
  for (const part of list.split(",")) {
    const [member = "", machine = member, ...more] = part.split("=");
    if (!member || !machine || more.length > 0 || Object.hasOwn(found, member)) throw new UsageError(`--machines: "${part}"`);
    found[member] = machine;
  }
  return found;
}

function told(r: ForkResult): string {
  const { timings: t } = r;
  if (r.outcome === "complete") {
    const connections = r.members.reduce((sum, m) => sum + m.connections, 0) / 2;
    return `fork ${r.fork} of ${r.group} is up after ${(t.total / 1000).toFixed(1)} s: ${r.members.length} machines, ${connections} connections between them. ` +
      `The originals were paused ${((t.paused ?? 0) / 1000).toFixed(1)} s.` + (r.rearms.length > 0 ? ` Armed again ${r.rearms.length} times.` : "") +
      r.members.map((m) => `\n  ${m.name}  ${m.fork}  ${m.new}`).join("");
  }
  const untouched = r.reached === "planned" || r.reached === "network-ready"; // it may have failed because an original did not run
  const doubts = r.doubts ?? [], unanswered = doubts.map((d) => `\n  NOT KNOWN ${d}`).join("");
  const end = r.outcome === "rolled-back" ? `${untouched ? "The originals were not touched" : "The originals run"} and nothing is left of the fork.`
    : doubts.length === 0 ? "It could not be put right completely. Run: parallax recover"
      : `${r.errors.length > 0 ? "It could not be put right completely. Run: parallax recover\n" : ""}${HINT(r.fork, r.report)}`;
  return `fork ${r.fork} of ${r.group} ${r.cancelled ? "was cancelled" : "failed"} at ${r.reached}.${r.errors.map((e) => `\n  ${e}`).join("")}${unanswered}\n${end}`;
}

const recovered = (r: RecoverResult, fork?: string): string =>
  `${r.operation}: ${r.outcome}${[...r.actions, ...r.errors.map((e) => `FAILED ${e}`), ...(r.doubts ?? []).map((d) => `NOT KNOWN ${d}`)].map((line) => `\n  ${line}`).join("")}` +
  (r.doubts?.length ? `\n  ${HINT(fork ?? "FORK", r.report)}` : "");

async function run(words: readonly string[], options: { name?: string | undefined; machines?: string | undefined; json: boolean; "take-over": boolean; exclusive: boolean }, c: Coordinator, cancel: AbortSignal): Promise<number> {
  const show = (value: unknown, lines: string) => process.stdout.write((options.json ? JSON.stringify(value, null, 1) : lines) + "\n");
  const [command, first, second, ...more] = words;
  const only = (n: number) => {
    if (words.length !== n || more.length > 0) throw new UsageError("wrong number of words");
  };
  switch (command) {
    case "group": {
      only(3);
      if (first === "create") {
        const group = await c.createGroup(second!, machines(options.machines), cancel);
        show(group, `group ${group.name}: ${group.members.map((m) => `${m.name} (${m.machine})`).join(", ")}`);
        return 0;
      }
      if (first !== "remove") throw new UsageError(`group ${first}`);
      await c.removeGroup(second!);
      show({ removed: second }, `group ${second} forgotten; its machines were not touched`);
      return 0;
    }
    case "fork": {
      only(2);
      if (!options.name) throw new UsageError("--name FORK is needed");
      const result = await c.fork({ group: first!, name: options.name }, cancel);
      show(result, told(result));
      return result.outcome === "complete" ? 0 : result.outcome === "rolled-back" ? 1 : 2;
    }
    case "list": {
      only(1);
      const all = (await c.list()).filter((j) => j.outcome !== "removed" && j.outcome !== "rolled-back");
      show(all.map((j) => ({ operation: j.id, group: j.group.name, fork: j.fork, outcome: j.outcome, state: j.state, startedAt: j.startedAt })),
        all.length === 0 ? "no forks" : all.map((j) => `${j.fork}  of ${j.group.name}  ${j.outcome}${j.outcome === "complete" ? "" : ` at ${j.state}`}  ${j.startedAt}`).join("\n"));
      return code(all.map((j) => j.outcome));
    }
    case "status": {
      only(2);
      const s = await c.status(first!);
      show(s, `${s.fork} of ${s.group}: ${s.outcome}` + s.members.map((m) => `\n  ${m.name}  ${m.machine ?? "-"}  ${m.phase}  ${m.ready ? "ready" : "not ready"}`).join(""));
      return code([s.outcome]);
    }
    case "remove": {
      only(2);
      const result = await c.remove(first!);
      show(result, recovered(result, first));
      return code([result.outcome]);
    }
    case "recover": {
      only(1);
      const all = await c.recover({ takeOver: options["take-over"] });
      const names = new Map((await c.list()).map((j) => [j.id, j.fork]));
      show(all, all.length === 0 ? "nothing to recover" : all.map((r) => recovered(r, names.get(r.operation))).join("\n"));
      return all.some((r) => r.outcome === "running") ? 2 : code(all.map((r) => r.outcome));
    }
    case "acknowledge": {
      if (words.length !== 3) only(2);
      const result = await c.acknowledge(first!, second);
      show(result, recovered(result, first));
      return code([result.outcome]);
    }
    default:
      throw new UsageError(command ? `no command ${command}` : "no command");
  }
}

async function main(): Promise<number> {
  let cloud: Cloud | undefined;
  try {
    let parsed;
    try {
      parsed = parseArgs({ allowPositionals: true, options: { name: { type: "string" }, machines: { type: "string" }, json: { type: "boolean", default: false }, "take-over": { type: "boolean", default: false }, exclusive: { type: "boolean", default: false }, adopt: { type: "boolean", default: false }, help: { type: "boolean", default: false } } });
    } catch (error) {
      throw new UsageError(text(error));
    }
    if (parsed.values.help) {
      process.stdout.write(USAGE + "\n");
      return 0;
    }
    if (parsed.positionals.length === 0) throw new UsageError("no command");
    const cancel = new AbortController();
    let times = 0;
    const interrupted = () => {
      times += 1;
      if (times >= 3) {
        say("Ended before the originals were seen to run. Run now: parallax recover");
        process.exit(2);
      }
      say(times === 1 ? "Cancelling. The originals are put right first." : "Still putting the originals right. Once more ends parallax at once.");
      cancel.abort();
    };
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, interrupted);
    cloud = await virtaxCloud();
    const protect = (process.env["PARALLAX_PROTECT"] ?? "").split(",").map((id) => id.trim()).filter(Boolean);
    return await run(parsed.positionals, parsed.values, coordinator({ cloud, state: stateDirectory(), protect, exclusive: parsed.values.exclusive, adopt: parsed.values.adopt }), cancel.signal);
  } catch (error) {
    say(`parallax: ${text(error)}`);
    if (error instanceof UsageError) {
      if (process.argv.length <= 2) say(USAGE);
      return 64;
    }
    // A fork that could not even connect has changed nothing. What a removal or a recovery was for is still to be done.
    return error instanceof CloudError && !["remove", "recover", "acknowledge"].includes(process.argv.slice(2).find((w) => !w.startsWith("-")) ?? "") ? 1 : 2;
  } finally {
    await cloud?.close().catch(() => {});
  }
}

const status = await main();
// What was written has to arrive. A request that never got an answer would keep the process.
await Promise.all([process.stdout, process.stderr].map((stream) => new Promise((done) => stream.write("", done))));
process.exit(status);
