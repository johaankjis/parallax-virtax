// Types the demonstration into a real bash under `script`, which keeps every byte with its real time.
//   node take.mjs STAGE_DIRECTORY OUT [STUB]     STUB: a file sourced in place of terminal.sh, for offline tests (stub.sh); the cluster is then not contacted
// Stops at the first answer that is not as expected, and types nothing more. Exit 0: whole take, 1: stopped, 3: whole, but a scene ran over its length.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const [stage, out, stub] = process.argv.slice(2), ROOT = fileURLToPath(new URL("../..", import.meta.url));
mkdirSync(out, { mode: 0o700 });
if (!stub) {
  const { virtaxCloud } = await import(join(ROOT, "cli/src/cloud.ts"));
  const cloud = await virtaxCloud({ endpoint: process.env["VIRTAX_API"] || "127.0.0.1", apiKey: readFileSync(join(homedir(), ".config/parallax/virtax-api-key"), "utf8").trim() });
  const [w] = await Promise.race([cloud.client.node.list({ kind: "worker" }), new Promise((_, no) => setTimeout(() => no(new Error("no answer in 10 s")), 10000))]);
  const free = Number(w?.poolFree) / 2 ** 30; await cloud.close();
  console.log(`pool free ${free.toFixed(2)} GiB`);
  if (!(free >= 42)) { console.log("STOPPED: less than 42 GiB free"); process.exit(1); }
}
const NONE = /relation "sacrificial_data" does not exist/;
// name, seconds, [line, what the answer must have, seconds of stillness after it]
const SCENES = [
  ["3-fork", 24, [['original "$CONNECTIONS"', /parallax-writer/, 3.5], ["parallax fork pg --name try-migration", /fork try-migration of pg is up after .*4 connections between them/s, 0]]],
  ["4-connections", 20, [['fork "$CONNECTIONS"', /parallax-writer/, 0]]],
  ["5-migration", 26, [['fork "DROP TABLE sacrificial_data"', /DROP TABLE\r?\n/, 0.8], ['fork "$TABLE"', NONE, 2], ['original "$TABLE"', /\n\s+50 \|/, 1.5], ['original "$ROWS"', /\n\s+\d+ \|/, 0.5], ['original "$ROWS"', /\n\s+\d+ \|/, 0]]],
  ["5c-isolation", 13, [["reach fork pg-1", /fork's pg-1.*: connected/, 0.8], ["reach original pg-1", /original's pg-1.*: no answer in 2 s/, 0]]],
  ["8a-removal", 11, [["parallax remove try-migration", /: removed\r?\n/, 0.5], ['original "$ROWS"', /\n\s+\d+ \|/, 0]]],
];
const wait = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const p = spawn("script", ["-q", "-f", "--log-out", join(out, "bytes"), "--log-timing", join(out, "timing"), "-c", "bash --norc --noprofile --noediting -i"], { env: { ...process.env, TERM: "xterm", PS1: "$ " }, stdio: ["pipe", "pipe", "inherit"] });
let seen = ""; p.stdout.on("data", (d) => (seen += d));
const prompt = async (from, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (/(^|\n|\x1b\[[0-9;]*[A-Za-z])\$ $/.test(seen.slice(from))) return true; await wait(20); } return false; };
const quick = async (line) => { const at = seen.length; p.stdin.write(line + "\n"); return (await wait(200), prompt(at + line.length, 20000)); };
const marks = []; let status = 0, stop;
const began = performance.now(), now = () => (performance.now() - began) / 1000;
await wait(500); p.stdin.write("PS1='$ '\n"); await wait(300);
if (!(await prompt(0, 5000)) || !(await quick("stty cols 78 rows 28")) || !(await quick(stub ? `source ${resolve(stub)}` : `source ${join(ROOT, "showcase/live/terminal.sh")} ${stage}`))) stop = "the terminal is not ready";
await wait(1000);
const answers = [];
for (const [name, length, steps] of stop ? [] : SCENES) {
  const mark = { name, length, start: now(), at: seen.length }; marks.push(mark);
  await wait(500);
  for (const [line, want, still] of steps) {
    const from = seen.length;
    for (const c of line) { p.stdin.write(c); await wait(38); }
    await wait(250); const asked = now(); p.stdin.write("\n");
    // The fork may take long: it is never cut off or repeated from here.
    const back = await prompt(from + line.length, line.startsWith("parallax fork") ? 240000 : 40000), answer = seen.slice(from + line.length);
    answers.push({ line, asked, answered: now(), seconds: +(now() - asked).toFixed(2), ok: back && want.test(answer), answer });
    if (!back || !want.test(answer)) { stop = `${line}: ${back ? "not the expected answer" : "no answer in time"}`; break; }
    await wait(still * 1000);
  }
  if (stop) break;
  mark.used = +(now() - mark.start).toFixed(2);
  if (mark.used > length) { status = 3; console.log(`${name}: ${mark.used} s, longer than ${length}`); }
  await wait((length - (now() - mark.start)) * 1000 + 300);
}
const rows = answers.filter((a) => a.line === 'original "$ROWS"').map((a) => +a.answer.match(/\n\s+(\d+) \|/)[1]);
if (!stop && !(rows[1] > rows[0] && rows[2] > rows[1])) stop = "the original has not gone on writing";
const table = (line) => answers.find((a) => a.line === line)?.answer.split(/\r?\n/).filter((l) => l.includes("|") && /\d/.test(l)).join("\n");
if (!stop && table('original "$CONNECTIONS"') !== table('fork "$CONNECTIONS"')) stop = "the connections of the fork are not those of the original";
if (stop) { status = 1; console.log(`STOPPED: ${stop}`); }
if (!answers.some((a) => a.line.startsWith("parallax fork") && !/\$ $/.test(a.answer))) p.stdin.write("exit\n"); else console.log("the fork has not answered; its shell is left alone");
writeFileSync(join(out, "take.json"), JSON.stringify({ status, stop, stub: !!stub, marks, answers }, null, 1) + "\n", { mode: 0o600 });
for (const a of answers) console.log(a.ok ? "ok  " : "FAIL", a.seconds, "s", a.line);
await Promise.race([new Promise((r) => p.on("close", r)), wait(3000)]);
process.exit(status);
