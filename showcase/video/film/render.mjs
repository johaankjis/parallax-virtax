/* Makes the video from the live take, the dashboard and the drawn scenes, without a cluster or a network.
     PLAYWRIGHT=DIR CHROMIUM=FILE FFMPEG=FILE node render.mjs OUTPUT_DIRECTORY [stills | assemble | SHOT ...]
   PLAYWRIGHT is a directory from which playwright-core can be loaded. Alone it draws every shot and assembles them;
   with names of shots it draws those again; `assemble` draws nothing; `stills` takes a few pictures of each shot.
   OUTPUT_DIRECTORY/voice.wav is the sound, if it is there. It writes shots/, film.mp4, review.mp4 with the words below the picture, and captions.srt. */
import { execFile } from "node:child_process";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
const run = promisify(execFile), here = new URL("./", import.meta.url), FPS = 30;
const [out, ...asked] = process.argv.slice(2), stills = asked[0] === "stills", { PLAYWRIGHT, CHROMIUM, FFMPEG } = process.env;
if (!out || !PLAYWRIGHT || !CHROMIUM || !FFMPEG) throw new Error("usage: PLAYWRIGHT=DIR CHROMIUM=FILE FFMPEG=FILE node render.mjs OUTPUT_DIRECTORY [stills]");

/* [shot, narration scene, seconds, picture]. Live: from the beginning of that scene of the take, uncut; only the stillness at its end is shorter than recorded.
   Replay: hold at `from`, then play to `to` at `speed`, then hold. */
const drawn = (name) => ({ drawn: name }), live = { live: true }, replay = (from, to, speed, wait, tag) => ({ view: "fork", from, to, speed, wait, tag });
export const SHOTS = [
  ["1-opening", 1, 15, drawn("opening")],
  ["2-group", 2, 18, drawn("group")],
  ["3-fork", 3, 24, live],
  ["4-connections", 4, 18, live],
  ["5-migration", 5, 24, live],
  ["5c-isolation", 6, 11, live],
  ["6a-pause", 7, 7, replay(300, 1700, 0.25, 0.4, "Replay of fork 20 of session B, slowed four times")],
  ["6b-diagram", 7, 26, drawn("diagram")],
  ["7-chart", 8, 18, drawn("chart")],
  ["8a-removal", 9, 8, live],
  ["8b-end", 9, 6, drawn("end")],
];

// ------------------------------------------------- the words, from narration.md, so there is only one copy of them
const has = (f) => access(`${out}/${f}`).then(() => true, () => false), TOTAL = SHOTS.reduce((a, s) => a + s[2], 0);
const said = [...(await readFile(new URL("../narration.md", here), "utf8")).matchAll(/^`(\d):(\d\d\.\d)` (.+)$/gm)].map(([, m, s, words]) => [m * 60 + Number(s), words]);
const stamp = (s) => new Date(Math.round(s * 1000)).toISOString().slice(11, 23).replace(".", ",");
/** Words as they are said: a figure and an abbreviation take longer than one. */
const LONG = { "4.7": 4, "0.8": 3, "880": 3, "9.38": 5, TCP: 2, IPv4: 3, eBPF: 2, PostgreSQL: 2 };
const spoken = (words) => words.split(" ").reduce((a, w) => a + (LONG[w.replace(/[.,:]+$/, "")] ?? 1), 0);
function captions() {
  return said.map(([at, words], i) => {
    const next = said[i + 1]?.[0] ?? TOTAL, count = spoken(words), long = Math.min(next - at - 0.1, count / 2.2 + 1.2), pace = count / (next - at);
    if (!(next > at) || pace > 2.6) throw new Error(`${pace.toFixed(1)} spoken words a second at ${stamp(at)}: too fast`);
    return `${i + 1}\n${stamp(at)} --> ${stamp(at + long)}\n${words}\n`;
  }).join("\n");
}

// ------------------------------------------------- the pictures
const { chromium } = createRequire(PLAYWRIGHT + "/")("playwright-core");
async function shoot([name, , seconds, what]) {
  const browser = await chromium.launch({ executablePath: CHROMIUM }), page = await browser.newPage({ viewport: { width: 1920, height: 1080 } }), trouble = [];
  page.on("pageerror", (e) => trouble.push(e.message)); page.on("console", (m) => trouble.push(m.text())); page.on("request", (r) => r.url().startsWith("file:") || trouble.push("network: " + r.url()));
  const total = seconds * FPS, dir = `${out}/frames/${name}`; await mkdir(dir, { recursive: true });
  let key, draw;
  if (what.drawn) {
    await page.goto(new URL("scenes.html?still", here).href);
    draw = (t) => page.evaluate(([n, ms]) => seek(n, ms), [what.drawn, t * 1000]); key = (t) => t;
  } else if (what.live) {
    await page.goto(new URL("terminal.html?still", here).href);
    const { from, recorded } = await page.evaluate((n) => ({ from: changes(n), recorded: marks.find((m) => m.name === n).recorded }), name);
    if (seconds > recorded || from.some((t) => t > seconds && t < recorded)) throw new Error(`${name}: something happens in the take after ${seconds} s`);
    key = (t) => from.findLastIndex((x) => x <= t + 1e-6); draw = (t) => page.evaluate(([n, s]) => show(n, s), [name, t]);
  } else {
    await page.goto(new URL(`../../dashboard/index.html?film&t=${what.from }#${what.view}`, here).href);
    if (what.tag) await page.evaluate((tag) => { const e = document.createElement("strong"); e.textContent = tag; e.style.cssText = "margin-left:auto;padding-right:1rem"; document.querySelector("header").append(e); }, what.tag);
    // At a frame, the time of the record is known: the same as playing, without lost frames.
    key = (t) => Math.min(what.from + Math.max(t - what.wait, 0) * 1000 * what.speed, what.to);
    draw = (t) => page.evaluate(([ms, speed, going]) => { pick.t = ms; pick.speed = speed; pick.playing = going; drawFork(); }, [key(t), what.speed, key(t) < what.to && key(t) > what.from]);
  }
  const list = [], picks = stills ? [0.12, 0.35, 0.6, 0.97].map((x) => Math.floor(total * x)) : Array.from({ length: total }, (_, i) => i);
  let last, file;
  for (const i of picks) {
    const k = key(i / FPS);
    if (k !== last) { await draw(i / FPS); file = `${String(i).padStart(4, "0")}.${stills ? "png" : "jpg"}`; await page.screenshot({ path: `${dir}/${file}`, ...(stills ? {} : { type: "jpeg", quality: 95 }) }); last = k; list.push([file, 0]); }
    list.at(-1)[1]++;
  }
  await browser.close();
  if (trouble.length) throw new Error(`${name}: ${trouble.join("; ")}`);
  if (stills) return;
  await writeFile(`${dir}/list.txt`, list.map(([f, c]) => `file '${f}'\nduration ${(c / FPS).toFixed(6)}\n`).join("") + `file '${list.at(-1)[0]}'\n`);
  await run(FFMPEG, ["-y", "-loglevel", "error", "-f", "concat", "-i", `${dir}/list.txt`, "-vf", `fps=${FPS},format=yuv420p`, "-frames:v", String(total), "-c:v", "libx264", "-crf", "17", "-preset", "fast", "-threads", "2", `${out}/shots/${name}.mp4`]);
}
await mkdir(`${out}/shots`, { recursive: true });
const names = SHOTS.map(([n]) => n), only = asked.filter((a) => a !== "stills" && a !== "assemble");
if (only.some((a) => !names.includes(a))) throw new Error(`shots are: ${names.join(", ")}`);
const queue = SHOTS.filter(([n]) => (only.length ? only.includes(n) : asked[0] !== "assemble")).sort((a, b) => (b[3].drawn ? b[2] : 1) - (a[3].drawn ? a[2] : 1));
await Promise.all(Array.from({ length: 5 }, async () => { for (let s; (s = queue.shift()); ) await shoot(s); }));
if (!stills) {
  const length = async (f) => { const [, h, m, s] = /Duration: (\d+):(\d+):([\d.]+)/.exec(await run(FFMPEG, ["-i", f], { cwd: out }).catch((e) => e.stderr)); return h * 3600 + m * 60 + Number(s); };
  const files = []; let total = 0;
  for (const [n, , planned] of SHOTS) {
    const file = `shots/${n}.mp4`, s = await length(file);
    files.push(file); total += s;
    if (Math.abs(s - planned) > 0.05) throw new Error(`${file} lasts ${s} s; the plan, and the words, have ${planned} s`);
  }
  if (total > 175) throw new Error(`${total} s is over the limit of 2:55`);
  await writeFile(`${out}/captions.srt`, captions());
  const voice = await has("voice.wav"); if (voice && (await length("voice.wav")) > total) throw new Error("the voice is longer than the film");
  const joined = files.map((_, i) => `[${i}:v]scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:-1:-1,setsar=1,fps=${FPS},format=yuv420p[v${i}]`).join(";") + ";" + files.map((_, i) => `[v${i}]`).join("") + `concat=n=${files.length},split[a][b];[b]pad=1920:1200:0:0:color=0x050a0f,subtitles=captions.srt:force_style='FontName=DejaVu Sans,FontSize=10,Outline=0,Shadow=0,MarginV=8'[w]`;
  const sound = voice ? ["-map", `${files.length}:a`, "-c:a", "aac", "-b:a", "192k"] : [];
  await run(FFMPEG, ["-y", "-loglevel", "error", ...files.flatMap((f) => ["-i", f]), ...(voice ? ["-i", "voice.wav"] : []), "-filter_complex", joined,
    "-map", "[a]", ...sound, "-c:v", "libx264", "-crf", "18", "-preset", "veryfast", "-movflags", "+faststart", "film.mp4", "-map", "[w]", ...sound, "-c:v", "libx264", "-crf", "21", "-preset", "veryfast", "-movflags", "+faststart", "review.mp4"], { cwd: out });
  await rm(`${out}/frames`, { recursive: true, force: true });
  console.log(`film.mp4: ${await length("film.mp4")} s, ${voice ? "with voice.wav" : "no sound"}`);
}
