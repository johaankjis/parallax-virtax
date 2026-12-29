/** The live runner against the SDK's fake control plane: gate, making the group, repeated forks, cleaning. PostgreSQL is stood in for. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Failed, control } from "virtax/testing";
import { EXPECTED, POSTGRES, SESSIONS, STARTUP, account, cleanUp, gate, identityProblems, locked, manifestProblems, run, type Expected, type Parts, type Session } from "../../bench/live.ts";
import { VirtaxCloud, virtaxCloud } from "../../src/cloud.ts";
import { coordinator } from "../../src/coordinator.ts";
import { Store } from "../../src/store.ts";
import { CloudError } from "../../src/types.ts";

type Any = any; // eslint-disable-line -- the fake's own types are loose
interface Agent { generation: string; members: Any[]; self: string; at: number; phase: string }

/** What the image says, as the cluster keeps it with a disk made of it: from the configuration of linux/amd64 (`sha256:6114b760…`) under the pinned index. */
const POSTGRES_SAYS = {
  image: POSTGRES, command: ["docker-entrypoint.sh"], args: ["postgres"], stop_signal: "INT",
  env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/postgresql/17/bin", GOSU_VERSION: "1.20", LANG: "en_US.utf8", PG_MAJOR: "17", PG_VERSION: "17.12-1.pgdg13+1", PGDATA: "/var/lib/postgresql/data" },
};
/** What `sleep` of coreutils does with its arguments: it ends at once if there are none, or if one of them is no time. */
const sleeps = ([command, ...times]: readonly string[]) => command === "sleep" && times.length > 0 && times.every((time) => /^(infinity|[0-9]+(\.[0-9]+)?[smhd]?)$/.test(time));

/**
 * `create`: what is asked for in place of what the runner asks for. `made`: what becomes of a machine of the session; it gets the fake's own record of it.
 * `silent`: no service answers, so that the setting up goes on until a machine stops.
 * The fake fills an empty command, and empty arguments, with what the image says, as the cluster does (`filled` in cluster/src/apply.rs of 0.1.19).
 */
async function world(t: test.TestContext, change: { failActivation?: number; create?: (asked: Any) => Any; made?: (machine: Any) => void; silent?: boolean } = {}) {
  const agents = new Map<string, Agent>(), directory = mkdtempSync(join(tmpdir(), "parallax-live-test-")), lines: string[] = [];
  let c: Any, activated = 0;
  const view = (id: string) => {
    const address = c.state.machines.get(id).shape.devices.find((d: Any) => d.net).net.address;
    let a = agents.get(id);
    if (!a) {
      const from = [...agents.values()].findLast((x) => x.phase === "released" && x.members.some((m) => m.new === address && m.name === x.self));
      if (from) {
        activated += 1;
        agents.set(id, (a = { ...from, at: Date.now(), phase: change.failActivation === activated ? "failed" : "active" }));
      }
    }
    const fork = a !== undefined && a.phase !== "armed" && a.phase !== "released";
    const status = a && {
      version: 1, generation: a.generation, self: a.self, phase: a.phase, ready: a.phase === "active", gate: a.phase === "armed" ? "closed" : a.phase === "active" ? "open" : "removed", address,
      // As the real one counts its reports: one when it is armed, the next at its release or when it wakes in a fork, and then one after the other.
      sequence: a.phase === "armed" ? 1 : a.phase === "released" ? 2 : 2 + Math.floor((Date.now() - a.at) / 20), t: 0, error: null, skipped: { not_established: {}, outside: 0, other_local: 0 }, counters: { rx: 0, tx: 0, gated: 0, collisions: 0, errors: 0, fresh: 0, unplanned: 0, malformed: 0 },
      flows: a.members.filter((m) => m.name !== a.self).map((m) => ({ peer: m.name, local_port: 5000, peer_port: 5000, inode: 1, state: "inherited", rx: 0, tx: 0 })),
    };
    return {
      version: 1, configured: true, configured_machine: id, restore_hook_seen: fork, generation: a?.generation ?? null, worker: !a ? "idle" : a.phase === "released" ? "exited" : "running",
      ready: a?.phase === "active", status: status ?? null, exit_code: a?.phase === "released" ? 0 : null, signal: null, error: null,
    };
  };
  c = await control({
    handlers: {
      "GuestService.Get": () => ({ ...EXPECTED.service, hooks: ["HOOK_AFTER_START_FROM_POINT"] }),
      "Inside.Call": (call: Any) => new Promise<void>((done, refuse) => {
        let start: Any;
        const said: Uint8Array[] = [];
        call.on("data", (r: Any) => { if (r.start) start = r.start; else if (r.chunk) said.push(r.chunk.bytes); });
        call.on("end", () => {
          if (change.silent || c.state.machines.get(start.machine)?.phase !== "PHASE_RUNNING") return refuse(new Failed("conflict", "the machine cannot do this in the phase it is in", { phase: "PHASE_STOPPED" }));
          const q = JSON.parse(Buffer.concat(said).toString());
          if (start.method.endsWith("Arm")) agents.set(start.machine, { ...q, at: Date.now(), phase: "armed" });
          if (start.method.endsWith("Release")) agents.get(start.machine)!.phase = "released";
          call.write({ bytes: Buffer.from(JSON.stringify(view(start.machine))) });
          done();
        });
      }),
    },
  } as Any);
  c.state.members.splice(1, 1);
  const real = (await virtaxCloud({ endpoint: "fake.example", apiKey: "secret-key" })) as VirtaxCloud;
  // The fake's list of guest services cannot be added to: they are put in afterwards.
  const bound = (target: object, name: PropertyKey) => {
    const value = Reflect.get(target, name) as unknown;
    return typeof value === "function" ? value.bind(target) : value;
  };
  const machine = new Proxy(real.client.machine, {
    get: (target, name) => name !== "create" ? bound(target, name) : async ({ services = [], ...rest }: Any) => {
      const made = await target.create(services.length > 0 && change.create ? change.create(rest) : rest);
      if (services.length > 0) {
        const m = c.state.machines.get(made.id), { run } = m.inside;
        m.inside.services = services.map((s: Any) => ({ ...s, config: null }));
        // A command that ends turns its machine off, and the cluster then wants it stopped. How it ended the cluster did not say (session A of 2026-12-27).
        if (!sleeps([...run.command, ...run.args])) setTimeout(() => Object.assign(m, { phase: "PHASE_STOPPED", wanted: "PHASE_STOPPED" }), 40);
        change.made?.(m);
      }
      return made;
    },
  });
  const disk = new Proxy(real.client.disk, {
    get: (target, name) => name !== "fromImage" ? bound(target, name) : async (image: string, options: Any) => {
      const made = await target.fromImage(image, options);
      if (image === POSTGRES) c.state.disks.get(made.id).says = structuredClone(POSTGRES_SAYS);
      return made;
    },
  });
  const cloud = new VirtaxCloud(new Proxy(real.client, { get: (target, name) => (name === "machine" ? machine : name === "disk" ? disk : bound(target, name)) }));
  const m0 = await cloud.client.machine.create({ name: "m0", from: await cloud.client.image.oci("busybox:1"), devices: [] }, { wait: true } as Any) as Any;
  assert.ok(m0);
  const inventory = (await cloud.list({ signal: AbortSignal.timeout(5000) })).map((i) => `${i.kind}:${i.id}`);
  const expected: Expected = { ...EXPECTED, build: "fake", inventory };
  const session: Session = { name: "A", required: 2, maxAttempts: 3, stopOnFirstFailure: false, setup: 20_000, attempts: 20_000 };
  const parts: Parts = {
    cloud, directory, expected, session, say: (line) => lines.push(line), cancel: new AbortController().signal, limits: { poll: 10, settle: 50, activate: 2000 }, pool: "10.232.0.0/16", simulated: true,
    prepare: async () => ({ afterRemoval: async () => [{ name: "stand-in", ok: true, detail: "", mandatory: true }] }),
  };
  t.after(async () => {
    await real.close();
    await c.close();
    await rm(directory, { recursive: true, force: true });
  });
  const now = async () => (await cloud.list({ signal: AbortSignal.timeout(5000) })).map((i) => `${i.kind}:${i.id}`).sort();
  const read = (name: string) => JSON.parse(readFileSync(join(directory, name), "utf8"));
  return { parts, lines, now, read, state: c.state, before: inventory.sort() };
}

test("a session forks until enough have passed, and leaves only what was there", async (t) => {
  const w = await world(t);
  assert.equal(await run(w.parts), 0, w.lines.join("\n"));
  assert.deepEqual(await w.now(), w.before);
  assert.equal(w.read("summary.json").successes, 2);
  assert.equal(w.read("verdict.json").met, true);
  const manifest = readFileSync(join(w.parts.directory, "MANIFEST.sha256"), "utf8");
  for (const name of ["attempts.jsonl", "before.json", "after.json", "report.md", "coordinator/groups/pg.json", "setup.json", "recovery.json", "verdict.json"]) assert.match(manifest, new RegExp(`  ${name}$`, "m"));
  // What the session said of itself before its attempts is sealed then: each of these by its length and its digest.
  const { tag } = w.read("session.json"), sealed = Object.keys(w.read("setup.json").files).sort();
  assert.deepEqual(sealed, ["before.json", "coordinator/groups/pg.json", "machines.json", "session.json", `session/evidence/${tag.slice(9)}/events.jsonl`]);
  assert.deepEqual(await manifestProblems(w.parts.directory), []);
  assert.deepEqual(await identityProblems(w.parts.directory), []);
});

// The review of d152f7d (live): the session's own log was deleted when the cleaning began, and the session passed.
test("a record of the session's own that is gone or changed after its attempts began keeps it from passing, and everything is removed all the same", async (t) => {
  const cases: Record<string, [(directory: string, tag: string) => void, RegExp]> = {
    "its own events are gone": [(directory, tag) => rmSync(join(directory, "session/evidence", tag.slice(9), "events.jsonl")), /evidence: session\/evidence\/op-\w+\/events\.jsonl does not begin with what it had when the attempts began/],
    "its own events are cut": [(directory, tag) => { const path = join(directory, "session/evidence", tag.slice(9), "events.jsonl"); writeFileSync(path, readFileSync(path, "utf8").split("\n").slice(3).join("\n")); }, /events\.jsonl does not begin with what it had/],
    "what was there before is written anew": [(directory) => writeFileSync(join(directory, "before.json"), JSON.stringify(JSON.parse(readFileSync(join(directory, "before.json"), "utf8")))), /evidence: before\.json is not what it was when the attempts began/],
    "the seal is gone": [(directory) => rmSync(join(directory, "setup.json")), /evidence: setup\.json, or session\.json, is missing or cannot be read/],
    "the seal is written anew": [(directory) => { const path = join(directory, "setup.json"), seal = JSON.parse(readFileSync(path, "utf8")); delete seal.files["before.json"]; writeFileSync(path, JSON.stringify(seal)); }, /evidence: setup\.json is not what was written when the attempts began/],
  };
  for (const [what, [change, found]] of Object.entries(cases)) await t.test(what, async (t) => {
    const w = await world(t), { directory } = w.parts;
    let done = false;
    const say = (line: string) => {
      w.lines.push(line);
      if (line !== "cleaning up") return;
      change(directory, w.read("session.json").tag);
      done = true;
    };
    assert.equal(await run({ ...w.parts, say }), 1, w.lines.join("\n"));
    assert.ok(done);
    const { met, passed, errors, left } = w.read("verdict.json");
    assert.deepEqual([met, passed, left], [false, false, []]);
    assert.match(errors.join("\n"), found);
    assert.equal(w.read("summary.json").met, false);
    assert.deepEqual(await w.now(), w.before);
  });
});

// The review of d152f7d (live): a record of the first fork was deleted while the last judgement was at the second, and the session passed.
test("evidence that goes while the evidence is judged for the last time, or right after it, keeps the session from passing", async (t) => {
  for (const when of ["during the last judgement", "after it"] as const) await t.test(when, async (t) => {
    const w = await world(t), { directory } = w.parts;
    let last = false, done = false;
    const first = () => join(directory, "coordinator/evidence", JSON.parse(readFileSync(join(directory, "attempts.jsonl"), "utf8").split("\n")[0]!).fork.operation, "result.json");
    const say = (line: string) => {
      w.lines.push(line);
      if (line === "cleaning up") last = true;
      if (when === "after it" && line === "writing the verdict and the manifest") { rmSync(first()); done = true; }
    };
    const prepare: Parts["prepare"] = async () => ({
      afterRemoval: async () => [{ name: "stand-in", ok: true, detail: "", mandatory: true }],
      judge: async (n) => {
        if (when === "during the last judgement" && last && n === 2) { rmSync(first()); done = true; }
        return [{ name: "stand-in", ok: true, detail: "", mandatory: true }];
      },
    });
    assert.equal(await run({ ...w.parts, say, prepare }), 1, w.lines.join("\n"));
    assert.ok(done);
    const { met, passed, errors, left } = w.read("verdict.json");
    assert.deepEqual([met, passed, left], [false, false, []]);
    assert.match(errors.join("\n"), when === "after it" ? /evidence: attempt 1: coordinator\/evidence\/op-\w+\/result\.json is gone after the evidence was judged/ : /evidence: attempt 1: coordinator\/evidence\/op-\w+\/result\.json is gone since it was recorded/);
    assert.equal(w.read("summary.json").met, false);
    assert.match(readFileSync(join(directory, "report.md"), "utf8"), /Problems with the evidence at the end/);
    assert.match(readFileSync(join(directory, "MANIFEST.sha256"), "utf8"), /  verdict\.json$/m);
    assert.deepEqual(await w.now(), w.before);
  });
});

// The same moment for what the session wrote of itself, for the list of its attempts, and for what is added: between the last judgement and the manifest.
test("what the session wrote of itself, or the list of its attempts, changed right after the last judgement keeps it from passing", async (t) => {
  const more = (path: string) => writeFileSync(path, `${readFileSync(path, "utf8")}\n`); // no reader of it would mind
  const cases: Record<string, [(directory: string) => void, RegExp]> = {
    "what was there before is written anew": [(directory) => more(join(directory, "before.json")), /evidence: before\.json is not what it was when the attempts began/],
    "its machines are written anew": [(directory) => more(join(directory, "machines.json")), /evidence: machines\.json is not what it was when the attempts began/],
    "which commit it was is gone": [(directory) => rmSync(join(directory, "versions.json")), /evidence: versions\.json is gone since the attempts began/],
    "the seal is written anew": [(directory) => more(join(directory, "setup.json")), /evidence: setup\.json is not what was written when the attempts began/],
    "the last attempt is taken from the list": [(directory) => {
      const path = join(directory, "attempts.jsonl"), lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
      writeFileSync(path, lines.slice(0, -1).map((line) => `${line}\n`).join(""));
    }, /evidence: attempts\.jsonl is not what was written into it/],
    "a file is added to an attempt": [(directory) => writeFileSync(join(directory, "attempts/attempt-0001/another.json"), "{}"), /evidence: attempt 1: attempts\/attempt-0001\/another\.json was added since it was recorded/],
    "a file of an attempt is changed": [(directory) => more(join(directory, "attempts/attempt-0001/operation.json")), /evidence: attempt 1: attempts\/attempt-0001\/operation\.json was changed after the evidence was judged/],
  };
  for (const [what, [change, found]] of Object.entries(cases)) await t.test(what, async (t) => {
    const w = await world(t), { directory } = w.parts;
    writeFileSync(join(directory, "versions.json"), JSON.stringify({ commit: "a stand-in" })); // as the command line writes it before a real session: sealed with the rest
    let done = false;
    const say = (line: string) => {
      w.lines.push(line);
      if (line !== "writing the verdict and the manifest") return;
      change(directory);
      done = true;
    };
    assert.equal(await run({ ...w.parts, say }), 1, w.lines.join("\n"));
    assert.ok(done);
    const { met, passed, errors, left } = w.read("verdict.json");
    assert.deepEqual([met, passed, left], [false, false, []]);
    assert.match(errors.join("\n"), found);
    assert.equal(w.read("summary.json").met, false);
    assert.match(readFileSync(join(directory, "MANIFEST.sha256"), "utf8"), /  verdict\.json$/m);
    assert.deepEqual(await w.now(), w.before);
  });
});

test("the manifest is held against what the attempts recorded, and the attempts against the session's own machines", async (t) => {
  const w = await world(t), { directory } = w.parts, path = join(directory, "MANIFEST.sha256");
  assert.equal(await run(w.parts), 0, w.lines.join("\n"));
  const lines = readFileSync(path, "utf8"), own = lines.split("\n").find((line) => /attempts\/attempt-0001\/operation\.json$/.test(line))!;
  for (const [now, found] of [
    [lines.replace(`${own}\n`, ""), /attempt 1: attempts\/attempt-0001\/operation\.json is gone after the evidence was judged/],
    [lines.replace(own, `${"0".repeat(64)}${own.slice(64)}`), /attempt 1: attempts\/attempt-0001\/operation\.json was changed after the evidence was judged/],
    [lines.split("\n").filter((line) => !line.endsWith("  after.json")).join("\n"), /after\.json is not there at the end/],
    [lines.split("\n").filter((line) => !line.endsWith("  setup.json")).join("\n"), /setup\.json is not there at the end/],
  ] as const) {
    writeFileSync(path, now);
    assert.match((await manifestProblems(directory)).join("; "), found);
  }
  writeFileSync(path, lines);
  // Another machine under a member's name, or the names of another session.
  const machines = w.read("machines.json"), about = w.read("session.json");
  writeFileSync(join(directory, "machines.json"), JSON.stringify({ ...machines, "pg-1": machines["pg-2"], "pg-2": machines["pg-1"] }));
  assert.match((await identityProblems(directory)).join("; "), /attempt 1: its fork is not one of the four machines of this session.*attempt 2: its fork is not one/);
  writeFileSync(join(directory, "machines.json"), JSON.stringify(machines));
  writeFileSync(join(directory, "session.json"), JSON.stringify({ ...about, tag: `${about.tag.slice(0, -4)}0000` }));
  assert.match((await identityProblems(directory)).join("; "), /attempt 1: \S+ of pg is not the name of this session's attempt 1/);
  writeFileSync(join(directory, "session.json"), JSON.stringify(about));
  assert.deepEqual(await identityProblems(directory), []);
  // And later, when the attempts are counted again: what the session sealed is held against the seal.
  rmSync(join(directory, "session/evidence", about.tag.slice(9), "events.jsonl"));
  mkdirSync(join(directory, "attempts/attempt-0003"));
  await account(directory);
  assert.equal(w.read("summary.json").met, false);
  assert.match(readFileSync(join(directory, "report.md"), "utf8"), /events\.jsonl is gone since the attempts began/);
});

test("a fork that never becomes active is a failure that is kept, and the count begins again", async (t) => {
  const w = await world(t, { failActivation: 2 });
  assert.equal(await run(w.parts), 0, w.lines.join("\n"));
  const { attempts, successes, resets } = w.read("summary.json");
  assert.deepEqual([attempts, successes, resets.length], [3, 2, 1]);
  assert.deepEqual(await w.now(), w.before);
});

test("an event of the setting up that could not be written keeps the session from passing", async (t) => {
  const w = await world(t), { event } = Store.prototype;
  let lost = 0;
  Store.prototype.event = function (one) {
    if (this.root.endsWith("session") && one.what === "agent status" && ++lost === 1) throw new Error("EIO");
    event.call(this, one);
  };
  try {
    assert.equal(await run({ ...w.parts, session: { ...w.parts.session, required: 1 } }), 1, w.lines.join("\n"));
  } finally {
    Store.prototype.event = event;
  }
  assert.ok(lost > 0);
  assert.deepEqual([w.read("verdict.json").met, w.read("verdict.json").passed], [true, false]);
  assert.deepEqual(await w.now(), w.before);
});

test("a recovery that could not look keeps the session from being cleaned; a request without an answer keeps it from being called clean at once", async (t) => {
  const w = await world(t), { cloud } = w.parts, { list, createNetwork } = cloud, parts = { ...w.parts, limits: { ...w.parts.limits, recovery: 400 } };
  // The first fork's network is asked for, never answered and never made. Then the cleaning cannot list.
  let asked = 0, blind = false;
  cloud.createNetwork = (async (...args: Any) => {
    if (++asked === 1) throw new CloudError("unknown", "injected", "injected");
    return (createNetwork as Any).apply(cloud, args);
  }) as typeof createNetwork;
  cloud.list = (async (...args: Any) => {
    if (blind) throw new CloudError("unknown", "injected", "injected");
    return (list as Any).apply(cloud, args);
  }) as typeof list;
  const say = (line: string) => { w.lines.push(line); if (line === "cleaning up") blind = true; };
  assert.equal(await run({ ...parts, say }), 2, w.lines.join("\n"));
  // A fork of which a request had no answer is not over, and no other is begun: the session ends there.
  assert.deepEqual([w.read("summary.json").attempts, w.read("verdict.json").met, w.read("verdict.json").passed], [1, false, false]);
  assert.match(w.read("verdict.json").errors.join(), /ended: attention/);
  assert.match(w.read("verdict.json").left.join(), /needs attention.*injected/);
  assert.ok((await (list as Any).call(cloud, { signal: AbortSignal.timeout(5000) })).length > w.before.length, "the originals are still there");
  // Now it can look. Nothing of that network is there, and nobody can know that none will come: everything is removed, and that is said.
  blind = false;
  const first = await cleanUp(parts);
  assert.equal(first.length, 1, first.join("\n"));
  assert.match(first[0]!, /^not known: a[0-9a-f]{4}-1 \(op-[0-9a-f]{16}\): the making of network: no answer, and nothing with its marks is there\. All that was there is removed; it may still arrive/);
  assert.deepEqual(await w.now(), w.before);
  assert.match(JSON.stringify(w.read("recovery.json")), /acknowledged: the making of network/);
  // Looked at again later: a cleaning that cannot look does not say that nothing came; one that can, and finds nothing, does.
  blind = true;
  assert.match((await cleanUp(parts)).join(), /needs attention.*could not be seen/);
  blind = false;
  assert.deepEqual(await cleanUp(parts), []);
  assert.deepEqual(await w.now(), w.before);
});

test("the gate refuses a strange machine, another build, another service and too little memory, and nothing is made", async (t) => {
  const w = await world(t);
  const other = (change: Partial<Expected>) => assert.rejects(run({ ...w.parts, expected: { ...w.parts.expected, ...change } }), /gate: not so/);
  await other({ build: "another" });
  await other({ service: { ...EXPECTED.service, image: "another@sha256:00" } });
  await other({ inventory: w.before.slice(1) });
  // Both looks have to show the machines that are to be there: the list, and the look at each.
  const { list } = w.parts.cloud, there = await list.call(w.parts.cloud, { signal: AbortSignal.timeout(5000) }), id = w.before.find((i) => i.startsWith("machine:"))!.slice(8), m0 = w.state.machines.get(id);
  w.parts.cloud.list = async () => there;
  w.state.machines.delete(id);
  await assert.rejects(gate(w.parts), /its machines are all there/);
  w.state.machines.set(id, m0);
  w.parts.cloud.list = list;
  const worker = w.state.members[0], free = worker.memory_in_use;
  worker.memory_in_use = worker.memory_total - 9 * 1024 ** 3;
  await assert.rejects(gate(w.parts), /10 GiB/);
  worker.memory_in_use = free;
  assert.deepEqual(await w.now(), w.before);
});

// Session A of 2026-12-27: `command: ["sleep", "infinity"], args: []` became `sleep infinity postgres`, and the runner asked the services of four stopped machines for six minutes.
test("the image's own arguments take the place of empty ones: what session A asked for ends at once, what is asked for now goes on", async (t) => {
  const w = await world(t), { client } = w.parts.cloud;
  const image = async () => client.image.oci((await client.disk.fromImage(POSTGRES, { architecture: "x86-64" })).id);
  const start = async (words: Any) => (await client.machine.create({ from: await image(), ...words, services: [{ service: "parallax-agent" }], devices: [] } as Any)).id;
  const read = async (id: Any) => { const m = await client.machine.get(id) as Any; return [[...m.command, ...m.args].join(" "), m.phase, m.wanted]; };
  const session = await start({ command: ["sleep", "infinity"], args: [] }), left = await start({ command: ["sleep", "infinity"] }), none = await start({}), now = await start(STARTUP);
  await sleep(100);
  assert.deepEqual(await read(session), ["sleep infinity postgres", "stopped", "stopped"]);
  assert.deepEqual(await read(left), ["sleep infinity postgres", "stopped", "stopped"], "saying that there are none is the same as saying nothing");
  assert.equal((await read(none))[0], "docker-entrypoint.sh postgres");
  assert.deepEqual(await read(now), ["sleep infinity", "running", "running"]);
});

test("a machine that does not run what was asked for, or does not run any more, ends the setting up at once, is named, and is cleaned away", async (t) => {
  const later = (ms: number, what: Any) => (m: Any) => { if (m.name === "live-machine-pg-2") setTimeout(() => Object.assign(m, what), ms); };
  const off = { phase: "PHASE_STOPPED", wanted: "PHASE_STOPPED" };
  const cases: Record<string, [Any, RegExp]> = {
    "what session A asked for": [{ create: (asked: Any) => ({ ...asked, command: ["sleep", "infinity"], args: [] }) }, /was to run \["sleep","infinity"\], and the cluster has it run \["sleep","infinity","postgres"\]/],
    "the image's own command": [{ create: ({ command: _c, args: _a, ...asked }: Any) => asked }, /the cluster has it run \["docker-entrypoint.sh","postgres"\]/],
    "stopped before it was ever seen running": [{ made: later(0, off) }, /pg-2 \(mch_\w+\): it does not run any more: it is stopped, wanted stopped/],
    "stopped after it had run": [{ made: later(60, off) }, /pg-2 \(mch_\w+\): it does not run any more: it is stopped, wanted stopped/],
    "stopped after it had run, though it is meant to run": [{ made: later(60, { phase: "PHASE_STOPPED" }) }, /pg-2 \(mch_\w+\): it does not run any more: it is stopped, wanted running/],
    "stopped, and the cluster says how": [{ made: later(0, { ...off, code: 1, ended: "code" }) }, /it is stopped, wanted stopped; its command ended with 1/],
  };
  for (const [what, [change, found]] of Object.entries(cases)) await t.test(what, async (t) => {
    const w = await world(t, { ...change, silent: true }), began = performance.now();
    assert.equal(await run(w.parts), 1, w.lines.join("\n"));
    assert.ok(performance.now() - began < 5_000, "at once, not when the time for it is over");
    const { errors, met, left } = w.read("verdict.json");
    assert.match(errors.join("; "), found);
    assert.deepEqual([met, left], [false, []]);
    assert.ok(!w.lines.some((line) => line === "setting up the application"));
    assert.deepEqual(await w.now(), w.before);
  });
});

test("a failure or an interruption while setting up is cleaned away", async (t) => {
  const failed = await world(t);
  assert.equal(await run({ ...failed.parts, prepare: async () => { throw new Error("initdb failed"); } }), 1);
  assert.match(failed.read("verdict.json").errors[0], /initdb failed/);
  assert.deepEqual(await failed.now(), failed.before);
  await assert.rejects(run(failed.parts), /1 sessions in it/);
  const w = await world(t);
  const cancel = new AbortController();
  assert.equal(await run({ ...w.parts, cancel: cancel.signal, prepare: async (_c, _m, stop) => { cancel.abort(); stop.throwIfAborted(); throw new Error("not reached"); } }), 1);
  assert.deepEqual(await w.now(), w.before);
});

test("interrupted at any request that makes something, which still arrives later: all of it is cleaned away", async (t) => {
  for (let nth = 1; nth <= 9; nth += 1) await t.test(`request ${nth}`, async (t) => {
    const w = await world(t), { cloud } = w.parts, change = cloud.change.bind(cloud), cancel = new AbortController();
    let asked = 0, ended = 0;
    cloud.change = ((call: Any, work: Any) => change(call, async () => {
      if ((asked += 1) !== nth) return work();
      setTimeout(() => cancel.abort(), 5);
      await sleep(120); // still on its way when nobody waits for it any more
      try {
        return await work(); // of something that was removed meanwhile nothing can be made
      } finally {
        ended += 1;
      }
    })) as typeof cloud.change;
    assert.equal(await run({ ...w.parts, cancel: cancel.signal }), 1, w.lines.join("\n"));
    assert.equal(ended, 1, "the cleaning waited for it");
    assert.deepEqual(await w.now(), w.before);
    await sleep(200);
    assert.deepEqual(await w.now(), w.before, "nothing comes later");
  });
});

test("after a killed run the cleaning works from the records, one at a time, and takes nothing with copied tags", async (t) => {
  const w = await world(t), { client } = w.parts.cloud, { directory } = w.parts;
  let ready!: () => void;
  const made = new Promise<void>((done) => (ready = done));
  void run({ ...w.parts, prepare: () => { ready(); return new Promise(() => {}); } }); // it goes no further, as if killed
  await made;
  assert.throws(() => locked(directory), /another parallax process/);
  const { tag } = w.read("session.json"), first = await client.network.create({ name: "copied", tags: [tag] });
  const second = await client.network.create({ name: "copied-too", tags: [tag], labels: { "parallax-operation": tag.replace("parallax-", ""), "parallax-key": "network" } });
  assert.equal((await w.now()).length, w.before.length + 11);

  // Records that are about somebody else's machines stop it before anything is changed.
  const strange = join(directory, "coordinator/operations/op-0000000000000000.json");
  mkdirSync(join(directory, "coordinator/operations"), { recursive: true });
  writeFileSync(strange, JSON.stringify({ version: 1, id: "op-0000000000000000", startedAt: "", outcome: "complete", group: { members: [{ name: "a", machine: "mch_other" }] } }));
  assert.match((await cleanUp(w.parts)).join(), /op-0000000000000000\.json: this session has not written it: .*nothing was touched/);
  assert.equal((await w.now()).length, w.before.length + 11);
  rmSync(strange);

  // Nor is a journal that a session cannot have written, such as that of a fork.
  const [file] = readdirSync(join(directory, "session/operations")), path = join(directory, "session/operations", file!), text = readFileSync(path, "utf8");
  for (const change of [{ fork: "one" }, { group: { version: 1, name: "pg", network: "", members: [{ name: "a", machine: "mch_other" }] } }, { pauseAsked: true }, { tag: "parallax-op-0000000000000000" },
    { owned: [{ key: "machine-other", kind: "machine", id: "mch_other", state: "made" }] }]) {
    writeFileSync(path, JSON.stringify({ ...JSON.parse(text), ...change }));
    await assert.rejects(cleanUp(w.parts), /not that of this session/);
  }
  writeFileSync(path, text);
  const about = readFileSync(join(directory, "session.json"), "utf8");
  for (const other of ["{}", "null", JSON.stringify({ version: 1, tag })]) {
    writeFileSync(join(directory, "session.json"), other);
    await assert.rejects(cleanUp(w.parts));
  }
  writeFileSync(join(directory, "session.json"), about);
  const nothing = mkdtempSync(join(tmpdir(), "parallax-live-none-"));
  await assert.rejects(cleanUp({ ...w.parts, directory: nothing }), /session\.json/);
  assert.deepEqual(readdirSync(nothing), []);
  rmdirSync(nothing);
  assert.equal((await w.now()).length, w.before.length + 11);

  assert.deepEqual(await cleanUp(w.parts), []);
  assert.deepEqual(await w.now(), [...w.before, `network:${first.id}`, `network:${second.id}`].sort());
  assert.deepEqual(await cleanUp(w.parts), [], "and once more");
});

/** A session whose runner was killed while it set up: its four machines are there, and no fork yet. */
async function killed(t: test.TestContext) {
  const w = await world(t), { directory } = w.parts;
  let ready!: () => void;
  const made = new Promise<void>((done) => (ready = done));
  void run({ ...w.parts, prepare: () => { ready(); return new Promise(() => {}); } });
  await made;
  const { tag, session } = w.read("session.json"), machines = w.read("machines.json") as Record<string, string>, owned = w.read(`session/operations/${tag.replace("parallax-", "")}.json`).owned as Any[];
  const id = "op-0123456789abcdef", name = `${session.name.toLowerCase()}${tag.slice(-4)}-1`;
  /** A journal that a fork of this session could have left. */
  const own: Any = {
    version: 1, id, tag: `parallax-${id}`, fork: name, startedAt: new Date().toISOString(), owner: null, state: "planned", outcome: "attention", network: null, members: [], generations: [], pauseAsked: false, paused: [], owned: [], errors: [], result: null,
    group: { version: 1, name: "pg", network: owned.find((o) => o.key === "network").id, members: Object.entries(machines).map(([member, machine]) => ({ name: member, machine })) },
  };
  const store = new Store(join(directory, "coordinator"));
  return { w, own, machines, store, path: join(directory, "coordinator/operations", `${id}.json`) };
}

test("the cleaning refuses a journal of another session, or of a group that is not exactly its own four, and touches nothing (finding 10)", async (t) => {
  const { w, own, machines, store, path } = await killed(t), { client } = w.parts.cloud, all = await w.now();
  const foreign = (await client.network.create({ name: "live-network", tags: [own.tag], labels: { "parallax-operation": own.id, "parallax-key": "network" } })).id as string;
  const members = own.group.members as Any[], group = (change: Any) => ({ group: { ...own.group, ...change } });
  const cases: [string, Any, RegExp][] = [
    ["the session journal of another session, without members", { fork: "live", group: { version: 1, name: "session", network: "", members: [] }, owned: [{ key: "network", kind: "network", id: foreign, state: "made" }] }, /its fork/],
    ["no members", group({ members: [] }), /its machines/],
    ["a member fewer", group({ members: members.slice(1) }), /its machines/],
    ["a member twice", group({ members: [...members.slice(1), members[1]] }), /its machines/],
    ["a member more", group({ members: [...members, { name: "other", machine: "mch_other" }] }), /its machines/],
    ["two members exchanged", group({ members: [{ ...members[0], machine: members[1].machine }, { ...members[1], machine: members[0].machine }, ...members.slice(2)] }), /its machines/],
    ["another's machine", group({ members: [{ ...members[0], machine: w.before[0]!.split(":")[1] }, ...members.slice(1)] }), /its machines/],
    ["another group", group({ name: "other" }), /its machines/],
    ["another network", group({ network: foreign }), /its machines/],
    ["another fork", { fork: "b0000-1" }, /its fork/],
    ["another tag", { tag: "parallax-op-0000000000000000" }, /its name or its version/],
    ["another version", { version: 2 }, /cannot be read|its name or its version/],
    ["a Milestone 0 thing among what it made", { owned: [{ key: "network", kind: "network", id: w.before[0]!.split(":")[1], state: "made" }] }, /what it has made/],
    ["an original among what it made", { owned: [{ key: "machine-pg-1", kind: "machine", id: machines["pg-1"], state: "made" }] }, /what it has made/],
    ["a key that no fork has", { owned: [{ key: "disk-pg-1", kind: "disk", id: "dsk_other", state: "made" }] }, /what it has made/],
    ["a pause of a machine it does not have", { pauseAsked: true, paused: ["other"] }, /its state/],
    ["an attempt that the session never began", { fork: `${own.fork.slice(0, -1)}999`, owned: [{ key: "network", kind: "network", id: foreign, state: "made" }] }, /its attempt/],
    ["no list of what it made", { owned: undefined }, /cannot be read|what it has made/],
  ];
  mkdirSync(join(w.parts.directory, "coordinator/operations"), { recursive: true });
  for (const [what, change, found] of cases) {
    writeFileSync(path, JSON.stringify({ ...own, ...change }));
    const left = await cleanUp(w.parts);
    assert.match(left.join(), found, what);
    assert.match(left.join(), /nothing was touched/, what);
    assert.deepEqual(await w.now(), [...all, `network:${foreign}`].sort(), what);
  }
  // Noted as another operation than the attempt was; and, with the note of this one, what it names is its own.
  writeFileSync(path, JSON.stringify({ ...own, owned: [{ key: "network", kind: "network", id: foreign, state: "made" }] }));
  const note = join(w.parts.directory, "attempts/attempt-0001/operation.json");
  mkdirSync(join(w.parts.directory, "attempts/attempt-0001"), { recursive: true });
  writeFileSync(note, JSON.stringify({ version: 1, attempt: 1, fork: own.fork, operation: "op-0000000000000000" }));
  assert.match((await cleanUp(w.parts)).join(), /its attempt/);
  assert.deepEqual(await w.now(), [...all, `network:${foreign}`].sort());
  rmSync(note);
  // A group of its machines on another network.
  rmSync(path);
  store.writeGroup({ ...own.group, network: foreign });
  assert.match((await cleanUp(w.parts)).join(), /groups\/pg\.json: it is not the group of this session; nothing was touched/);
  assert.deepEqual(await w.now(), [...all, `network:${foreign}`].sort());
  rmSync(join(w.parts.directory, "coordinator/groups/pg.json"));
  // Under the name of another operation; and one of its own that names a fork of its own, which is accepted.
  writeFileSync(path, JSON.stringify({ ...own, id: "op-fedcba9876543210", tag: "parallax-op-fedcba9876543210" }));
  assert.match((await cleanUp(w.parts)).join(), /its name is not that of the operation in it/);
  await store.writeJournal(own);
  assert.deepEqual(await cleanUp(w.parts), []);
  assert.deepEqual(await w.now(), [...w.before, `network:${foreign}`].sort());
});

test("a strange journal that comes in after the check is not touched either: not recovered, not acknowledged, not removed (finding 10)", async (t) => {
  for (const outcome of ["attention", "complete"] as const) await t.test(outcome, async (t) => {
    const { w, own, machines } = await killed(t), { cloud } = w.parts, id = "op-fedcba9876543210", call = { signal: AbortSignal.timeout(10_000) };
    // Of a group of the same machines under another name, one of which somebody has paused: with `exclusive` a recovery would resume it.
    await cloud.pause(machines["pg-1"]!, call);
    const late = { ...own, id, tag: `parallax-${id}`, fork: "foreign", outcome, pauseAsked: outcome === "attention", paused: [] };
    const { journals } = Store.prototype;
    let reads = 0;
    mkdirSync(join(w.parts.directory, "coordinator/operations"), { recursive: true });
    Store.prototype.journals = function () {
      if (this.root.endsWith("coordinator") && (reads += 1) === 2) writeFileSync(join(this.root, "operations", `${id}.json`), JSON.stringify(late));
      return journals.call(this);
    };
    let left: string[];
    try {
      left = await cleanUp(w.parts).catch((error: Error) => [error.message]); // either way the command ends with 2
    } finally {
      Store.prototype.journals = journals;
    }
    assert.ok(reads >= 2);
    assert.match(left.join(), /nothing was touched: .*its fork|this session has not written it: its fork/);
    assert.equal((await cloud.machine(machines["pg-1"]!, call)).phase, "paused");
    const now = JSON.parse(readFileSync(join(w.parts.directory, "coordinator/operations", `${id}.json`), "utf8"));
    assert.deepEqual([now.outcome, now.acknowledged], [outcome, undefined]);
    assert.ok(Object.values(machines).every((machine) => w.state.machines.has(machine)), "the machines that it names are there");
  });
});

test("what could not be written for certain, or was in doubt, at any step of the cleaning is said and ends it with 2, whatever the journals say later (finding 11)", async (t) => {
  const w = await world(t), { cloud } = w.parts, { createNetwork } = cloud, { writeJournal } = Store.prototype, parts = { ...w.parts, limits: { ...w.parts.limits, request: 300 } };
  // The fork's network is asked for and never answered. Every write of its acknowledgement says that it failed, and is there all the same.
  cloud.createNetwork = (async () => { throw new CloudError("unknown", "timed-out", "injected"); }) as Any;
  let failed = 0;
  Store.prototype.writeJournal = async function (j) {
    await writeJournal.call(this, j);
    if (j.acknowledged && this.root.endsWith("coordinator")) { failed += 1; throw new Error("EIO"); }
  };
  try {
    assert.equal(await run(parts), 2, w.lines.join("\n"));
  } finally {
    Store.prototype.writeJournal = writeJournal;
    cloud.createNetwork = createNetwork;
  }
  assert.ok(failed > 0);
  const { left, passed } = w.read("verdict.json");
  assert.equal(passed, false);
  assert.match(left.join("\n"), /not known: a[0-9a-f]{4}-1 \(op-[0-9a-f]{16}\): the making of network: no answer/);
  assert.match(left.join("\n"), /not known: .*whether it is closed: .*EIO/);
  // The next cleaning, with everything written, is clean.
  assert.deepEqual(await cleanUp(parts), []);
  assert.deepEqual(await w.now(), w.before);
});

test("an attempt that the runner did not survive is counted as failed by the cleaning", async (t) => {
  const w = await world(t), { directory } = w.parts;
  assert.equal(await run(w.parts), 0, w.lines.join("\n"));
  assert.equal(w.read("summary.json").met, true);
  mkdirSync(join(directory, "attempts/attempt-0003"));
  await account(directory);
  const { attempts, successes, consecutive, met } = w.read("summary.json");
  assert.deepEqual([attempts, successes, consecutive, met], [3, 2, 0, false]);
  assert.match(readFileSync(join(directory, "report.md"), "utf8"), /runner ended during this attempt/);
  await account(directory);
  assert.equal(w.read("summary.json").attempts, 3, "once");
});

test("evidence of an earlier fork that is gone or changed at the end keeps either session from passing, and everything is removed all the same", async (t) => {
  for (const [name, change] of [["A", "gone"], ["B", "gone"], ["B", "changed"]] as const) await t.test(`${name} ${change}`, async (t) => {
    const w = await world(t), { directory } = w.parts;
    let done = false;
    const say = (line: string) => {
      w.lines.push(line);
      if (!line.startsWith("attempt 1: passed")) return;
      const first = JSON.parse(readFileSync(join(directory, "attempts.jsonl"), "utf8")), path = join(directory, "coordinator/evidence", first.fork.operation, change === "gone" ? "result.json" : "events.jsonl");
      if (change === "gone") rmSync(path);
      else writeFileSync(path, readFileSync(path, "utf8").replace('"outcome":"ok"', '"outcome":"refused"'));
      done = true;
    };
    assert.equal(await run({ ...w.parts, say, session: { ...SESSIONS[name]!, required: 3 } }), 1, w.lines.join("\n"));
    assert.ok(done);
    const { met, passed, errors, left } = w.read("verdict.json");
    assert.deepEqual([met, passed, left], [false, false, []]);
    assert.match(errors.join("\n"), change === "gone" ? /evidence: attempt 1: .*result\.json is gone/ : /evidence: attempt 1: .*events\.jsonl was changed/);
    assert.equal(w.read("summary.json").met, false);
    assert.match(readFileSync(join(directory, "report.md"), "utf8"), /Problems with the evidence at the end/);
    assert.deepEqual(await w.now(), w.before);
  });
});

test("a fork of a group that was exchanged under the session's own name is refused before anything is asked", async (t) => {
  const w = await world(t), { cloud, directory } = w.parts, { client } = cloud, asked: string[] = [];
  let foreign = "", machines: Any;
  for (const what of ["pause", "resume"] as const) {
    const real = cloud[what].bind(cloud);
    cloud[what] = (async (id: string, call: Any) => { asked.push(`${what} ${id}`); return real(id, call); }) as Any;
  }
  const code = await run({ ...w.parts, prepare: async (c, m) => {
    machines = m;
    const network = (await c.machine(m["pg-1"], { signal: AbortSignal.timeout(5000) })).nets[0]!.network;
    foreign = ((await client.machine.create({ name: "someone-else", from: await client.image.oci("busybox:1"), ...STARTUP, services: [{ service: "parallax-agent" }], devices: [client.machine.device.net({ name: "eth0", network: network as Any, names: ["other"], egress: false })] } as Any, { wait: true } as Any)) as Any).id;
    return {
      beforeFork: async () => {
        const outsider = coordinator({ state: join(directory, "coordinator"), cloud: c });
        await outsider.removeGroup("pg");
        await outsider.createGroup("pg", { ...m, "pg-1": foreign });
      },
      afterRemoval: async () => [{ name: "stand-in", ok: true, detail: "", mandatory: true }],
    };
  } });
  assert.equal(code, 2, w.lines.join("\n"));
  assert.deepEqual(asked, []);
  assert.match(JSON.stringify(w.read("attempts.jsonl")), /nothing was touched: this session has not written it: its machines/);
  assert.match(w.read("verdict.json").left.join(), /it is not the group of this session; nothing was touched/);
  assert.ok([foreign, ...Object.values(machines as Record<string, string>)].every((id) => w.state.machines.has(id)));
});
