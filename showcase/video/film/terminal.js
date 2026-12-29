"use strict";
/* The live scenes: what the terminal showed, byte for byte and at its real time, from take.js. Left: the terminal. Right: a map that changes only when an answer has come.
   show(scene, seconds) draws a moment. Open terminal.html#3-fork to watch one. The colours, the headings and the map are ours; the terminal's text is not touched, but for the masks of masked.py. */
const { events, marks, answers, source } = window.TAKE, svg = document.querySelector("#s"), COLS = 78, ROWS = 28;
const C = { page: "#15212c", bar: "#0b131a", ink: "#eef1f4", quiet: "#9fb0bf", line: "#3a4c5b", o: "#6fb0f5", f: "#f58a4e", ok: "#5fd08a", bad: "#ff8d85", card: "#1c2b38" };
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
const text = (x, y, s, size, c = C.ink, o = {}) => `<text x="${x}" y="${y}" font-size="${size}" text-anchor="${o.a ?? "start"}" font-weight="${o.w ?? 400}" style="fill:${c};font-family:'DejaVu Sans${o.m ? " Mono" : ""}',${o.m ? "monospace" : "sans-serif"}">${s}</text>`;
const nth = (line, n = 0) => answers.filter((a) => a.line === line)[n];
const A = { conn: nth('original "$CONNECTIONS"'), fork: nth("parallax fork pg --name try-migration"), conn2: nth('fork "$CONNECTIONS"'), drop: nth('fork "DROP TABLE sacrificial_data"'), gone: nth('fork "$TABLE"'), table: nth('original "$TABLE"'),
  rows1: nth('original "$ROWS"'), rows2: nth('original "$ROWS"', 1), own: nth("reach fork pg-1"), other: nth("reach original pg-1"), remove: nth("parallax remove try-migration"), rows3: nth('original "$ROWS"', 2) };

/** The terminal's lines at a moment. Knows only what the take has: text, line ends and nothing else. */
function screen(t) {
  const lines = ["$ "];
  for (const [at, s] of events) {
    if (at > t) break;
    for (const c of s) { if (c === "\n") lines.push(""); else if (c === "\x1b") throw new Error("an escape sequence"); else if (c !== "\r" && c !== "\x07") lines[lines.length - 1] += c; }
  }
  // Broken between words at the width of the picture. A terminal breaks inside them.
  return lines.flatMap((l) => { const out = []; while (l.length > COLS && l.trim().includes(" ")) { const k = l.lastIndexOf(" ", COLS); out.push(l.slice(0, k)); l = l.slice(k + 1); } return [...out, l]; });
}
/** A figure is read off the answer on the screen, never typed in here. */
const output = (a) => events.filter(([at]) => at > a.asked && at <= a.answered + 0.05).map(([, s]) => s).join("");
const count = (a) => Number(/\n\s+(\d+) \|/.exec(output(a))[1]), [, up, paused] = /after ([\d.]+) s.*paused ([\d.]+) s/s.exec(output(A.fork));

const AT = { client: [0, 78], "pg-1": [213, 78], "pg-2": [426, 8], "pg-3": [426, 148] }, ROLE = { client: "keeps writing", "pg-1": "primary", "pg-2": "replica", "pg-3": "replica" };
function group(y, title, c, state, notes, live, hot) {
  const x = 1262, wire = (a, dy, b, ey) => `<path d="M${x + AT[a][0] + 156} ${y + 58 + AT[a][1] + dy}L${x + AT[b][0]} ${y + 58 + AT[b][1] + ey}" stroke="${c}" stroke-width="${hot ? 7 : 4}"/>`;
  let s = `<rect x="1236" y="${y}" width="640" height="382" rx="12" fill="${C.card}" stroke="${live ? c : C.line}" stroke-width="3" ${live ? "" : 'stroke-dasharray="10 9"'}/>` + text(x, y + 42, title, 27, live ? c : C.quiet, { w: 650 }) + text(1850, y + 41, state, 21, C.quiet, { a: "end" });
  if (live) s += wire("client", 26, "pg-1", 26) + wire("client", 56, "pg-1", 56) + wire("pg-1", 26, "pg-2", 42) + wire("pg-1", 56, "pg-3", 42);
  for (const [m, [dx, dy]] of Object.entries(AT)) s += `<g opacity="${live ? 1 : 0.35}"><rect x="${x + dx}" y="${y + 58 + dy}" width="156" height="82" rx="9" fill="${C.page}" stroke="${live ? c : C.quiet}" stroke-width="3"/>` + text(x + dx + 14, y + 92 + dy, m, 24, C.ink, { w: 650 }) + text(x + dx + 14, y + 122 + dy, ROLE[m], 19, C.quiet) + "</g>";
  return s + notes.map(([words, k], i) => text(x, y + 330 + i * 33, words, 23, k ?? C.ink, { w: 600 })).join("");
}
function heading(name, t) {
  if (name === "3-fork") return t < A.fork.asked - 1.6 ? ["Four machines, four established TCP connections", "PostgreSQL's own list: the client's two sessions, and the two replicas."]
    : t < A.fork.answered ? ["One command forks the whole group", "Running. This is the command's real waiting time."]
    : ["One command forks the whole group", `Second fork of this group. The first, made off camera, was slower: paused ${(source.firstFork.paused / 1000).toFixed(1)} s, up after ${(source.firstFork.up / 1000).toFixed(1)} s.`];
  if (name === "4-connections") return ["The fork holds the same four connections", t < A.conn2.answered ? "The same question, now to the fork." : "Same process, same port, same start time, to the microsecond. Nobody reconnected."];
  if (name === "5-migration") return t < A.table.asked - 1 ? ["Destroy a table, but only in the fork", "Never do this in production. This is a branch of it."] : ["The original still has its table", t < A.rows2.answered ? "The same table, asked in the original." : `And its client goes on writing: ${count(A.rows1)} rows, then ${count(A.rows2)}.`];
  if (name === "5c-isolation") return ["Two separate networks", t < A.other.answered ? "Asked from the fork's own client machine." : "The fork's client reaches its own primary. The original does not answer it."];
  return ["One command removes the fork", t < A.rows3.answered ? "Its machines, disks, restore points and network." : "The fork is gone. The original goes on writing."];
}
function show(name, s) {
  const mark = marks.find((m) => m.name === name), t = mark.start + s, lines = screen(t), top = Math.max(0, lines.length - ROWS), [title, words] = heading(name, t);
  const after = (a) => t >= a.answered, forked = after(A.fork) && !after(A.remove), hot = name === "4-connections" && after(A.conn2);
  let p = `<rect width="1920" height="1080" fill="${C.page}"/><rect width="1920" height="62" fill="${C.bar}"/><circle cx="50" cy="31" r="9" fill="${source.stub ? C.quiet : "#ff5f56"}"/>`
    + text(72, 40, source.stub ? "TEST WITH STAND-IN COMMANDS, NOT LIVE" : "Genuine live session, real execution times", 25, C.ink, { w: 650 }) + text(1876, 40, "Rendered from its timed log. Commands entered by a script. Addresses and machine IDs masked.", 21, C.quiet, { a: "end" });
  p += text(44, 124, title, 42, C.ink, { w: 700 }) + text(44, 166, words, 26, C.quiet);
  lines.slice(top).forEach((l, i) => {
    const y = 218 + i * 30, m = /^\$ (original|fork|parallax|reach)\b/.exec(l), last = i === lines.length - top - 1, w = 14.45;
    if (hot && /^ (parallax-|pg-)/.test(l)) p += `<rect x="38" y="${y - 23}" width="${68 * w}" height="30" fill="#2b4a38"/>`;
    const colour = /^ERROR/.test(l) ? C.bad : /: connected$/.test(l) ? C.ok : /: no answer/.test(l) ? C.bad : C.ink;
    if (m) p += `<text x="44" y="${y}" font-size="24" style="fill:${C.ink};font-family:'DejaVu Sans Mono',monospace"><tspan style="fill:${C.quiet}">$ </tspan><tspan font-weight="700" style="fill:${m[1] === "original" ? C.o : m[1] === "fork" ? C.f : C.ink}">${m[1]}</tspan>${esc(l.slice(2 + m[1].length))}</text>`;
    else p += text(44, y, esc(l), 24, colour, { m: 1 });
    if (last) p += `<rect x="${44 + l.length * w + 2}" y="${y - 20}" width="13" height="26" fill="${C.ink}"/>`;
  });
  const wrote = [A.rows3, A.rows2, A.rows1].find(after), first = [];
  if (after(A.conn)) first.push(["4 open TCP connections"]);
  if (after(A.remove)) first.length = 0; else if (after(A.table)) first[0] = ["Table intact: 50 rows", C.ok];
  if (wrote) first.push([`Client still writing: ${count(wrote)} rows`, C.ok]);
  p += group(196, "Original", C.o, "its own network", first, true, hot);
  const notes = [];
  if (forked) { if (after(A.drop)) notes.push(["Table dropped", C.bad]); else if (after(A.conn2)) notes.push(["The same 4 connections", C.ok]); else notes.push([`Up after ${up} s`], [`Originals paused ${paused} s`]); }
  if (forked && after(A.other)) notes.push(["Original: no answer", C.bad]); else if (forked && after(A.own)) notes.push(["Own primary: connected", C.ok]);
  p += group(656, "Fork", C.f, forked ? "a network of its own" : after(A.remove) ? "removed" : t >= A.fork.asked ? "being made" : "not made yet", notes, forked, hot);
  if (forked && after(A.other)) p += `<path d="M1236 617H1470M1642 617H1876" stroke="${C.bad}" stroke-width="5" stroke-dasharray="14 10"/>` + text(1556, 625, "no answer", 23, C.bad, { a: "middle", w: 650 });
  svg.innerHTML = p;
}
/** The moments, in seconds of the scene, at which the picture changes. */
window.changes = (name) => { const { start } = marks.find((m) => m.name === name); return [...events.map(([t]) => t), ...answers.flatMap((a) => [a.answered, a.asked]), A.fork.asked - 1.6, A.table.asked - 1].map((t) => t - start).filter((t) => t > 0).sort((a, b) => a - b); };
if (new URLSearchParams(location.search).has("still")) window.ready = true;
else { const name = location.hash.slice(1) || "3-fork", { recorded } = marks.find((m) => m.name === name), t0 = performance.now(); (function tick(now) { show(name, (Math.max(now - t0, 0) / 1000) % recorded); requestAnimationFrame(tick); })(t0); }
