// Every field of every record of a fork, changed in turn: taken away, changed into something else of its kind, and into what the same field says elsewhere
// in the same record. Each change is found, except in the fields listed here, of which no other record says anything.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { coordinatorProblems } from "../../../bench/evidence.ts";
import { load, PART, PARTS, Rig, shared } from "../fake/support.ts";

type Any = any; // eslint-disable-line -- what is changed here has no right type any more
type Path = (string | number)[];
const make = await load();

/** Fields that have to be there and of their kind, and are otherwise only what they say. */
const FREE: readonly [file: string, field: RegExp, why: string][] = [
  ["events.jsonl", /^\d+\.at$/, "the wall clock, which may be set at any time"],
  ["journal", /^startedAt$/, "the wall clock"],
  ["journal", /^group\.network$/, "the live runner holds it against its own"],
  ["agents.json", /^(released-[^.]*|active)\.\w+\.status\.t$/, "the agent's own clock, in a report that no later reading repeats"],
  ["agents.json", /^(released-[^.]*|active)\.\w+\.status\.counters\.(?!errors)\w+$/, "counts of packets, likewise"],
  ["agents.json", /^(released-[^.]*|active)\.\w+\.status\.flows\.\d+\.(rx|tx)$/, "counts of packets, likewise"],
  ["agents.json", /^sequences\.\w+\.[01]$/, "the first two of three counts: any that is later than the arming and earlier than the next is as good"],
];

/** Of an arming that was given up for an opening connection nothing was read again before its release: its clock and its counts of packets are only what they say. */
const GIVEN_UP = /^armed-1\.\w+\.status\.(t|counters\.(?!errors)\w+|flows\.\d+\.(rx|tx))$/;
/** Requests that are asked until they say what is waited for. That there is a last one is tested in evidence.test.ts. */
const OFTEN = new Set(["read original", "agent status", "read networks", "read machines", "point ready", "disk ready", "prepare fork", "running", "read fork", "list owned", "look at"]);

function* leaves(value: Any, path: Path = []): Generator<Path> {
  if (path.length > 0) yield path;
  if (value !== null && typeof value === "object") for (const key of Object.keys(value)) yield* leaves(value[key], [...path, Array.isArray(value) ? Number(key) : key]);
}
const at = (value: Any, path: Path) => path.reduce((v, key) => v[key], value);
const changed = (value: Any, path: Path, change: (parent: Any, key: string | number) => void): Any => {
  const copy = structuredClone(value);
  change(at(copy, path.slice(0, -1)), path.at(-1)!);
  return copy;
};

/** What this field could be instead: of the same kind, and what it is somewhere else. */
function others(root: Any, path: Path, seen: Map<string, Set<string>>): Any[] {
  const was = at(root, path), key = String(path.at(-1));
  if (typeof was === "boolean") return [!was];
  // Of a time, more than what lies between two events: a millisecond more or less is as true as what was measured.
  if (typeof was === "number") return ["ms", "took"].includes(key) ? [was + 1000] : [was + 1000, ...(was >= 1 ? [was - 1] : [])];
  const elsewhere = [...(seen.get(key) ?? [])].map((v) => JSON.parse(v) as Any).filter((v) => JSON.stringify(v) !== JSON.stringify(was))
    // On its way to a state, or there: either may be what a look sees.
    .filter((v) => !(typeof was === "string" && was.endsWith(`, wanted ${v}`)));
  if (typeof was === "string") return [`${was}x`, ...elsewhere.slice(0, 3)];
  if (was === null) return ["x", 1, ...elsewhere.slice(0, 2)];
  return [];
}

for (const rearmed of [false, true]) test(`no field of the records of a fork can be taken away or changed without being found${rearmed ? " (re-armed)" : ""}`, async () => {
  const rig = await Rig.group(make);
  if (rearmed) rig.cluster.agents = { bravo: { opening: (arm) => (arm <= 1 ? { SYN_SENT: 1 } : {}) } };
  const own = await rig.coordinator().fork({ group: "shop", name: "one", check: async () => ({ ok: true, detail: "fine" }) });
  await rig.coordinator().remove("one");
  // All shards change the records of one fork, that of the first to have them: another's has a look more or less.
  const FILES = ["events.jsonl", "agents.json", "journal", "result.json"], where = (operation: string, file: string) => join(rig.state, file === "journal" ? `operations/${operation}.json` : `evidence/${operation}/${file}`);
  const [records] = shared(`records ${rearmed}`, [{ fork: own, files: FILES.map((file) => readFileSync(where(own.operation, file), "utf8")) }]), fork = records!.fork;
  mkdirSync(join(rig.state, "evidence", fork.operation), { recursive: true });
  FILES.forEach((file, i) => writeFileSync(where(fork.operation, file), records!.files[i]!));
  assert.deepEqual(await coordinatorProblems(rig.state, fork), []);
  const missed: string[] = [];
  let tried = 0;
  for (const file of FILES) {
    const path = where(fork.operation, file), was = readFileSync(path, "utf8"), lines = file.endsWith("jsonl");
    const root: Any = lines ? was.trimEnd().split("\n").map((l) => JSON.parse(l)) : JSON.parse(was), seen = new Map<string, Set<string>>();
    for (const leaf of leaves(root)) {
      const value = at(root, leaf);
      if (value === null || typeof value !== "object") seen.set(String(leaf.at(-1)), (seen.get(String(leaf.at(-1))) ?? new Set()).add(JSON.stringify(value)));
    }
    const look = async (what: string, change: () => Any) => {
      if ((tried += 1) % PARTS !== PART) return;
      const value = change();
      writeFileSync(path, lines ? value.map((v: Any) => `${JSON.stringify(v)}\n`).join("") : JSON.stringify(value));
      if ((await coordinatorProblems(rig.state, fork)).length === 0) missed.push(`${file} ${what}`);
    };
    for (const leaf of leaves(root)) {
      const name = leaf.join("."), last = leaf.at(-1)!, value = at(root, leaf), free = FREE.some(([f, field]) => f === file && field.test(name)) || (rearmed && file === "agents.json" && GIVEN_UP.test(name)) ||
        (lines && last === "detail" && at(root, [leaf[0]!]).what === "check") || (lines && last === "ms" && leaf[0] === root.length - 1); // what the caller's check says; how long the last step took
      // Whether something was read once or once more is no matter.
      const often = lines && leaf.length === 1 && value.type === "call" && OFTEN.has(value.what);
      if (!often && !(free && (typeof last === "number" || /\.not_established\./.test(name)))) await look(`${name} is gone (${JSON.stringify(value)?.slice(0, 120)})`, () => changed(root, leaf, (p) => { if (Array.isArray(p)) p.splice(last as number, 1); else delete p[last]; }));
      if (typeof last === "number" && !free && !often) await look(`${name} is there twice (${JSON.stringify(value)?.slice(0, 120)})`, () => changed(root, leaf, (p) => p.splice(last, 0, structuredClone(p[last]))));
      if (free) continue;
      for (const other of others(root, leaf, seen)) await look(`${name} is ${JSON.stringify(other)}, not ${JSON.stringify(value)}`, () => changed(root, leaf, (p) => { p[last] = other; }));
    }
    writeFileSync(path, was);
  }
  assert.deepEqual(await coordinatorProblems(rig.state, fork), []);
  // run.ts adds these up.
  const ran = Math.floor(tried / PARTS) + (PART > 0 && PART <= tried % PARTS ? 1 : 0);
  console.log(`SWEEP ${JSON.stringify({ name: `tampering${rearmed ? " re-armed" : ""}`, part: PART, parts: PARTS, total: tried, ran, failed: missed.length, stood: 0 })}`);
  assert.deepEqual(missed, []);
});
