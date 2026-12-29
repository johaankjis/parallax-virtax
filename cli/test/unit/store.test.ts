import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Held, PROCESSES, Store, fate, lives, me, seenAlive, type Processes } from "../../src/store.ts";
import { UsageError } from "../../src/types.ts";

const place = () => mkdtempSync(join(tmpdir(), "parallax-store-"));
/** The boot and the process namespace of this process, as an owner's `started` begins. */
const here = me().started.replace(/ \d+$/, "");
/** No process has this number: it is above what the kernel gives out. */
const NOBODY = 999_999_999;
const errno = (code: string) => Object.assign(new Error(code), { code });
/** `/proc/PID/stat` of a process that started at this tick, whatever its name. */
const stat = (ticks: string, state = "S") => `7 (a) b) ${state} ${Array.from({ length: 18 }, (_, n) => n).join(" ")} ${ticks} 0 0`;

test("one owner at a time; the next one after it lets go", () => {
  const root = place(), a = new Store(root), b = new Store(root);
  const open = a.lock("pg", lives);
  assert.throws(() => b.lock("pg", lives), /another parallax process/);
  b.lock("other", lives)();
  open();
  open();
  for (let i = 0; i < 5; i += 1) b.lock("pg", lives)();
  assert.equal(readdirSync(join(root, "locks")).filter((n) => n.startsWith("group-pg.")).length, 1);
  rmSync(root, { recursive: true });
});

test("a dead owner's lock is taken over; a reused process ID is not its owner", () => {
  const root = place(), store = new Store(root);
  assert.ok(lives(me()));
  // This process's number, in this boot and namespace, with another start time: the owner has ended and its number was given out again.
  const reused = { pid: process.pid, started: `${here} 1` };
  assert.equal(fate(reused), "ended");
  writeFileSync(join(root, "locks/group-pg.7"), JSON.stringify({ version: 1, owner: reused }));
  store.lock("pg", lives);
  assert.throws(() => store.lock("pg", lives), /another parallax process/);
  rmSync(root, { recursive: true });
});

test("what became of an owner is said only as far as the system says it", () => {
  const owner = { pid: 4242, started: "boot-a pid:[1] 777" };
  const system = (over: Partial<Processes>): Processes => ({ place: () => "boot-a pid:[1]", probe: () => {}, stat: () => stat("777"), ...over });
  assert.equal(fate(owner, system({})), "alive");
  assert.equal(fate(owner, system({ probe: () => { throw errno("EPERM"); } })), "alive", "one that may not be signalled is there");
  assert.equal(fate(owner, system({ probe: () => { throw errno("ESRCH"); } })), "ended");
  assert.equal(fate(owner, system({ stat: () => stat("778") })), "ended", "its number was given to another");
  assert.equal(fate(owner, system({ stat: () => stat("777", "Z") })), "ended", "a zombie does nothing more");
  // Whatever cannot be read says nothing. None of these is a death.
  assert.equal(fate(owner, system({ place: () => { throw errno("EACCES"); } })), "unknown", "the boot cannot be read");
  assert.equal(fate(owner, system({ place: () => "boot-b pid:[1]" })), "unknown", "it ran before a restart");
  assert.equal(fate(owner, system({ place: () => "boot-a pid:[2]" })), "unknown", "it ran in another container");
  assert.equal(fate(owner, system({ stat: () => { throw errno("EACCES"); } })), "unknown", "/proc hides it");
  assert.equal(fate(owner, system({ stat: () => "nonsense" })), "unknown");
  assert.equal(fate(owner, system({ probe: () => { throw errno("EIO"); } })), "unknown");
  assert.equal(fate({ pid: 4242, started: "another boot:1" }, system({})), "unknown", "written by an older parallax");
  assert.equal(fate({ pid: 0, started: "boot-a pid:[1] 777" }, system({})), "unknown");
  // It ended between the two looks.
  let looks = 0;
  assert.equal(fate(owner, system({ probe: () => { if (++looks > 1) throw errno("ESRCH"); }, stat: () => { throw errno("ENOENT"); } })), "ended");
  // The real system, for a process that is not there, and for one of another boot.
  assert.equal(fate({ pid: NOBODY, started: `${here} 1` }), "ended");
  assert.equal(fate({ pid: process.pid, started: "0000 pid:[0] 1" }), "unknown");
  assert.deepEqual([lives({ pid: process.pid, started: "0000 pid:[0] 1" }), seenAlive({ pid: process.pid, started: "0000 pid:[0] 1" })], [true, false]);
});

test("a process that cannot tell which one it is begins nothing", () => {
  const blind: Processes = { ...PROCESSES, stat: () => { throw errno("EACCES"); } };
  assert.throws(() => me(blind), (e: Error) => e instanceof UsageError && /cannot tell which process it is.*changes nothing/.test(e.message));
  assert.throws(() => me({ ...PROCESSES, place: () => { throw errno("EACCES"); } }), UsageError);
});

test("a lock whose holder cannot be looked up is not taken, and says what can be done", () => {
  const root = place(), store = new Store(root), holder = { pid: process.pid, started: "0000 pid:[0] 1" };
  writeFileSync(join(root, "locks/group-pg.3"), JSON.stringify({ version: 1, owner: holder }));
  assert.throws(() => store.lock("pg", lives), (e: Error) => e instanceof Held && /whether it has ended cannot be seen from here.*parallax recover --take-over/.test(e.message));
  // On the caller's word it has ended. One that is seen to run is never taken from.
  store.lock("pg", seenAlive);
  assert.throws(() => store.lock("pg", seenAlive), /another parallax process/);
  rmSync(root, { recursive: true });
});

test("many processes racing for a dead owner's lock never hold it together", async () => {
  const root = place();
  new Store(root);
  writeFileSync(join(root, "locks/group-pg.1"), JSON.stringify({ version: 1, owner: { pid: NOBODY, started: `${here} 1` } }));
  const script = `
    import { Store, lives } from ${JSON.stringify(new URL("../../src/store.ts", import.meta.url).href)};
    import { mkdirSync, rmdirSync } from "node:fs";
    const store = new Store(${JSON.stringify(root)}), end = Date.now() + 1500; let held = 0;
    while (Date.now() < end) {
      let open; try { open = store.lock("pg", lives); } catch (e) { if (e.name !== "UsageError") throw e; await new Promise((r) => setTimeout(r, Math.random() * 3)); continue; }
      mkdirSync(${JSON.stringify(join(root, "critical"))}); held += 1; rmdirSync(${JSON.stringify(join(root, "critical"))}); open();
    }
    console.log(held);`;
  const runs = await Promise.all(Array.from({ length: 4 }, async () => {
    const child = spawn(process.execPath, ["--input-type=module-typescript", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    const [code] = await once(child, "close");
    return { code, held: Number(out) };
  }));
  assert.ok(runs.every((r) => r.code === 0), JSON.stringify(runs));
  assert.ok(runs.reduce((sum, r) => sum + r.held, 0) > 10, JSON.stringify(runs));
  rmSync(root, { recursive: true });
});

test("files are private", () => {
  const root = join(place(), "state"), store = new Store(root);
  store.writeGroup({ version: 1, name: "pg", network: "n", members: [] });
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(statSync(join(root, "groups/pg.json")).mode & 0o777, 0o600);
  assert.equal(store.group("pg")?.name, "pg");
  store.removeGroup("pg");
  assert.equal(store.group("pg"), undefined);
  rmSync(join(root, ".."), { recursive: true });
});
