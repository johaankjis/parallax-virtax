/** smoke.ts against the SDK's fake control plane over real gRPC, with the real `parallax` command. PostgreSQL and its checks are stood in for. Nothing live. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, beforeEach, afterEach, test } from "node:test";
import { access, wireFake } from "../../cli/test/fake/wire.ts";
import { machine } from "./sql.ts";
import { FORK, ROOM, TREES, accepted, command, type Stage } from "./smoke.ts";

const KEY = "a-key-that-must-not-be-kept", ROOT = resolve(import.meta.dirname, "../..");
let wire: Awaited<ReturnType<typeof wireFake>>, ids: Record<string, string>, whole: unknown, directory: string, lines: string[];
before(async () => {
  wire = await wireFake();
  const made = await wire.originals();
  // The fake's four machines have other names; which is which does not matter to the command.
  ids = Object.fromEntries(["pg-1", "pg-2", "pg-3", "client"].map((name, i) => [name, Object.values(made)[i]!]));
  whole = wire.count();
});
after(() => wire.close());
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "parallax-smoke-")); lines = []; writeFileSync(join(directory, "machines.json"), JSON.stringify(ids)); });
afterEach(() => rm(directory, { recursive: true, force: true }));

const verdict = { name: "stand-in", ok: true, detail: "", mandatory: true };
const stage = (more: Partial<Stage> = {}): Stage => ({
  directory, machines: ids as Stage["machines"], access: { endpoint: access.endpoint, apiKey: KEY }, protect: [], forks: 2, poll: 20, stop: new AbortController().signal, say: (line) => lines.push(line),
  checks: { afterRemoval: async () => [verdict], requiredChecks: ["stand-in"] }, free: async () => ROOM, inventory: async () => JSON.stringify(wire.count()), ...more,
});
const clean = () => {
  assert.deepEqual(wire.count(), whole);
  assert.deepEqual([...new Set(Object.values(ids).map((id) => wire.phase(id)))], ["PHASE_RUNNING"]);
};
const commands = () => readFileSync(join(directory, "commands.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { words: string[]; code: number });

test("two forks by the command: each is judged and removed, and the key is nowhere", async () => {
  const seen: string[] = [];
  await command(stage({ checks: { requiredChecks: ["stand-in"], forkCheck: async (n, _, f) => { seen.push(`${n}: ${f.members.map((m) => m.name).sort()}`); return { ok: true, detail: "" }; }, afterRemoval: async () => [verdict] } }));
  assert.deepEqual(seen, ["1: client,pg-1,pg-2,pg-3", "2: client,pg-1,pg-2,pg-3"]);
  assert.equal(commands().filter((c) => c.words[0] === "fork").length, 2);
  assert.ok(commands().every((c) => c.code === 0));
  assert.match(lines.join("\n"), /fork try-migration of pg is up after [0-9.]+ s: 4 machines/);
  const files = readdirSync(directory, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
  assert.ok(files.length > 10);
  for (const file of files) assert.ok(!readFileSync(file, "utf8").includes(KEY), file);
  clean();
});

test("a check that fails, a check that is missing and an inventory that differs end it, and the fork is removed", async () => {
  const cases: [Partial<Stage>, RegExp][] = [
    [{ checks: { forkCheck: async () => ({ ok: false, detail: "a gap in the rows" }), afterRemoval: async () => [verdict] } }, /the checks failed: a gap in the rows/],
    [{ checks: { forkCheck: async () => { throw new Error("no answer"); }, afterRemoval: async () => [verdict] } }, /no answer/],
    [{ checks: { requiredChecks: ["stand-in", "isolation"], afterRemoval: async () => [verdict] } }, /isolation was not judged/],
    [{ checks: { afterRemoval: async () => [{ ...verdict, ok: false, detail: "changed" }] } }, /stand-in: changed/],
    [{ inventory: async () => String(Math.random()) }, /inventory is not as before/],
  ];
  for (const [more, why] of cases) {
    await assert.rejects(command(stage(more)), why);
    clean();
    await rm(join(directory, "command"), { recursive: true });
  }
});

test("no fork is begun with too little room in the pool, or after the end was asked for", async () => {
  await assert.rejects(command(stage({ free: async () => ROOM - 1 })), /no further fork is begun/);
  await rm(join(directory, "command"), { recursive: true });
  await assert.rejects(command(stage({ stop: AbortSignal.abort() })), /ended before the next fork/);
  assert.equal(commands().filter((c) => c.words[0] === "fork").length, 0);
  clean();
});

test("while the group stays up a fork by hand is found by sql.ts, and is removed at the end if it was forgotten", async () => {
  let room = ROOM;
  const going = command(stage({ forks: 0, hold: 60_000, free: async () => room }));
  const until = async (what: RegExp) => { while (!lines.some((l) => what.test(l))) await new Promise((r) => setTimeout(r, 10)); };
  await until(/READY for 1 minutes/);
  assert.throws(() => machine(directory, "fork", "pg-1"), /there is no fork/);
  const env = { ...process.env, VIRTAX_API: access.endpoint, VIRTAX_API_KEY: KEY, PARALLAX_STATE: join(directory, "command") };
  const code = await new Promise((done) => spawn(process.execPath, [join(ROOT, "cli/src/main.ts"), "fork", "pg", "--name", FORK], { env, stdio: "ignore" }).on("close", done));
  assert.equal(code, 0);
  assert.equal(machine(directory, "original", "pg-1"), ids["pg-1"]);
  const copy = machine(directory, "fork", "pg-1");
  assert.ok(wire.phase(copy) === "PHASE_RUNNING" && copy !== ids["pg-1"]);
  room = ROOM - 1;
  await until(/STOP: only 42.00 GiB/);
  room = ROOM;
  writeFileSync(join(directory, "finish"), "");
  await going;
  assert.ok(commands().some((c) => c.words.join(" ") === `remove ${FORK}`));
  clean();
});

test("it rejects unapproved commits and checks each requested source tree", () => {
  const git = (...args: string[]) => execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8" }).trim();
  const head = git("rev-parse", "HEAD");
  assert.throws(() => accepted(ROOT, "0".repeat(40)), /not the approved/);
  const current = Object.fromEntries(Object.keys(TREES).map((name) => [name, git("rev-parse", `${head}:${name}`)]));
  assert.doesNotThrow(() => accepted(ROOT, head, current));
  assert.throws(() => accepted(ROOT, head, { ...current, agent: "0".repeat(40) }), /agent\/ is not that of the accepted commit/);
});
