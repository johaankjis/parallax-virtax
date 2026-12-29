/** The command itself, as a process of its own, over real gRPC against the SDK's fake control plane. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, test } from "node:test";
import { access, wireFake } from "../fake/wire.ts";

const KEY = "a-key-that-must-not-be-kept";
let wire: Awaited<ReturnType<typeof wireFake>>, ids: Record<string, string>, state: string, whole: unknown;
before(async () => {
  wire = await wireFake();
  ids = await wire.originals();
  whole = wire.count();
  state = mkdtempSync(join(tmpdir(), "parallax-cli-test-"));
});
after(async () => {
  await wire.close();
  await rm(state, { recursive: true, force: true });
});

function parallax(words: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [join(import.meta.dirname, "../../src/main.ts"), ...words], {
    env: { ...process.env, VIRTAX_API: access.endpoint, VIRTAX_API_KEY: KEY, PARALLAX_STATE: state, ...env }, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
  });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  return { child, ended: new Promise<{ code: number | null; out: string; err: string }>((done) => child.on("close", (code) => done({ code, out, err }))) };
}
const run = (...words: string[]) => parallax(words).ended;
const phases = () => Object.values(ids).map((id) => wire.phase(id));
const allRun = () => assert.deepEqual([...new Set(phases())], ["PHASE_RUNNING"]);
const machines = () => Object.entries(ids).map(([name, id]) => `${name}=${id}`).join(",");
async function paused(): Promise<void> {
  for (let i = 0; i < 20_000; i += 1) {
    if (phases().every((p) => p === "PHASE_PAUSED")) return;
    await sleep(1);
  }
  assert.fail("never paused");
}

test("wrong use ends with 64 and starts nothing", async () => {
  const all = await Promise.all([run(), run("nothing"), run("fork", "shop"), run("fork", "nogroup", "--name", "x"), run("status", "none"), run("--what"), run("group", "create", "g", "--machines", "a=b=c")]);
  assert.deepEqual(all.map((r) => r.code), all.map(() => 64), JSON.stringify(all));
  assert.deepEqual(wire.count(), whole);
});

test("group, fork, list, status, remove, and nothing to recover", async () => {
  const made = await run("group", "create", "shop", "--machines", machines());
  assert.equal(made.code, 0, made.err);
  const forked = await run("fork", "shop", "--name", "one", "--json");
  assert.equal(forked.code, 0, forked.err + forked.out);
  assert.equal(JSON.parse(forked.out).outcome, "complete");
  assert.match((await run("list")).out, /^one {2}of shop {2}complete/);
  const status = JSON.parse((await run("status", "one", "--json")).out);
  assert.equal(status.members.every((m: { ready: boolean }) => m.ready), true);
  assert.equal((await run("fork", "shop", "--name", "one")).code, 64, "the name is taken");
  assert.equal((await run("group", "remove", "shop")).code, 64, "the group has a fork");
  assert.equal((await run("remove", "one")).code, 0);
  assert.equal((await run("recover")).out, "nothing to recover\n");
  assert.deepEqual(wire.count(), whole);
  allRun();
});

test("Ctrl-C while the originals are paused: they run again, nothing is left, status 1", async () => {
  const fork = parallax(["fork", "shop", "--name", "two"]);
  await paused();
  fork.child.kill("SIGINT");
  const { code, out, err } = await fork.ended;
  assert.equal(code, 1, out + err);
  assert.match(out, /cancelled/);
  allRun();
  assert.deepEqual(wire.count(), whole);
});

test("killed while the originals are paused: a new process reports them, and resumes them on the operator's word; it says what it cannot know, and only the operator's word ends it", async () => {
  const fork = parallax(["fork", "shop", "--name", "three"]);
  await paused();
  fork.child.kill("SIGKILL");
  await fork.ended;
  assert.equal((await run("fork", "shop", "--name", "four")).code, 64, "not before it is recovered");
  let recovered = await run("recover");
  // Nothing of the fork is left. What the killed process asked for last may have had no answer, and may still arrive: that is not an end.
  assert.equal(recovered.code, 2, recovered.err + recovered.out);
  assert.match(recovered.out, /: attention\n/);
  assert.match(recovered.out, /NOT KNOWN a pause or a resume of the originals: the process that asked for them did not record that every one had its answer/);
  assert.match(recovered.out, /Look at the originals; then run: parallax acknowledge three/);
  // The pauses were the killed process's, and no other may end them without the operator's word.
  assert.match(recovered.out, /NOT KNOWN original \S+ \(\S+\) is paused, and this run of parallax has no claim to that pause: .*: it is not resumed/);
  // Without the report that names these originals, the operator's word closes nothing.
  const bare = await run("acknowledge", "three");
  assert.equal(bare.code, 2, bare.err + bare.out);
  assert.match(bare.out, /not closed: .*then acknowledge [0-9a-f]{8}/);
  recovered = await run("recover", "--exclusive");
  assert.equal(recovered.code, 2, recovered.err + recovered.out);
  assert.doesNotMatch(recovered.out, /it is not resumed/);
  allRun();
  assert.deepEqual(wire.count(), whole);
  // Again, and it changes nothing; and no other fork of the group is begun meanwhile.
  const again = await run("recover", "--json");
  assert.equal(again.code, 2);
  assert.deepEqual(JSON.parse(again.out).map((r: { outcome: string; actions: string[]; errors: string[] }) => [r.outcome, r.actions, r.errors]), [["attention", [], []]]);
  const refused = await run("fork", "shop", "--name", "four");
  assert.equal(refused.code, 64);
  assert.match(refused.err, /fork three of shop was not finished; run parallax recover first, and then parallax acknowledge three/);
  assert.equal((await run("list")).code, 2);
  const closed = await run("acknowledge", "three");
  assert.equal(closed.code, 0, closed.err + closed.out);
  assert.match(closed.out, /: rolled-back\n {2}acknowledged: a pause or a resume of the originals/);
  assert.equal((await run("acknowledge", "three")).code, 64, "nothing is left to take note of");
  assert.equal((await run("recover")).out, "nothing to recover\n");
  allRun();
  assert.deepEqual(wire.count(), whole);
});

test("without a cluster: status 1, and the key is nowhere on disk", async () => {
  assert.equal((await parallax(["fork", "shop", "--name", "five"], { VIRTAX_API: "127.0.0.1:1" }).ended).code, 1);
  const files = readdirSync(state, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  assert.ok(files.length > 5);
  for (const f of files) assert.equal(readFileSync(join(f.parentPath, f.name), "utf8").includes(KEY), false, f.name);
});
