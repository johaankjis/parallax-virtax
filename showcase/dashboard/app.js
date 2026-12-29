"use strict";
/* Draws docs/evidence, as build.py puts it into data.js. Nothing here makes up a value: what is not in the record is not drawn, or is said to be missing. */
const E = window.EVIDENCE;
const VIEWS = [["fork", "Fork"], ["connections", "Connections"], ["migration", "Migration"], ["results", "Results"], ["how", "How it works"]];
const MEMBERS = ["client", "pg-1", "pg-2", "pg-3"], SERVERS = ["pg-1", "pg-2", "pg-3"];
const LOOKS = { "before-fork": "before the fork", "fork-initial": "first reading in the fork", "fork-after": "after the migration", "original-initial": "after the fork was removed", "original-after": "at the end" };
const $ = (selector, root = document) => root.querySelector(selector);
const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const ms = (v) => Math.round(v).toLocaleString("en-US") + " ms", sec = (v, n = 2) => (v / 1000).toFixed(n) + " s", n = (v) => v.toLocaleString("en-US");
const yes = (text) => `<span class="yes">${esc(text)}</span>`, no = (text) => `<span class="no">${esc(text)}</span>`, cut = (text) => `<span class="cut">${esc(text)}</span>`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const query = new URLSearchParams(location.search);
const pick = { session: query.get("session") === "a" ? "a" : "b", fork: 0, view: "fork", t: 0, playing: false, speed: 1 };
pick.fork = Math.min(Math.max(Number(query.get("n")) || E.sessions[pick.session].forks.length, 1), E.sessions[pick.session].forks.length);
if (query.has("film")) document.documentElement.classList.add("film");
if (query.get("theme") === "dark") document.documentElement.dataset.theme = "dark";
const session = () => E.sessions[pick.session], fork = () => session().forks[pick.fork - 1];

// ---------------------------------------------------------------- what was so at a time

const start = (f, state) => f.states.find(([s]) => s === state)[1];
const gone = (f) => f.removalMs + f.removal[1];
const end = (f) => f.looks["original-after"].ms;
/** What the record says of an original at `t`. The names are those of the last answer that was recorded. */
function original(f, m, t) {
  const at = f.members[m];
  if (t < at.gateClosed) return ["Running", ""];
  if (t < at.pauseAsked) return ["Running, gate closed", "gate"];
  if (t < at.paused) return ["Pause asked", "gate"];
  if (t < at.pointAsked) return ["Paused", "held"];
  if (t < at.pointReady) return ["Paused, capturing", "held"];
  if (t < at.running) return ["Paused, captured", "held"];
  if (t < at.gateOpen) return ["Running, gate closed", "gate"];
  return ["Running", ""];
}
function copy(f, m, t) {
  const at = f.members[m];
  if (t >= gone(f)) return ["Removed", "absent"];
  if (t >= f.removalMs) return ["Being removed", "gate"];
  if (t >= start(f, "checking")) return ["Running, agent active", ""];
  if (t >= at.forkRunning) return ["Running, not yet active", "gate"];
  if (t >= at.forkMade) return ["Created", "gate"];
  return ["Not created", "absent"];
}
const last = (f, names, t) => names.filter((name) => f.looks[name].ms <= t).at(-1);
const PHASES = [["planned", "Plan"], ["arming", "Close gates, list connections"], ["pausing", "Pause all four"], ["capturing", "Capture all four"], ["resuming", "Resume the originals"], ["releasing", "Open the gates"],
  ["copying", "Copy the disks"], ["creating", "Create four machines"], ["activating", "Activate inherited connections"], ["checking", "Check PostgreSQL in the fork"], ["complete", "Fork checked"]];
function phase(f, t) {
  if (t < 0) return "Before the command";
  if (t >= gone(f)) return "Fork removed, originals read again";
  if (t >= f.removalMs) return "Remove the fork";
  return PHASES.filter(([state]) => start(f, state) <= t).at(-1)?.[1] ?? "Plan";
}

// ---------------------------------------------------------------- views

const PLACE = { client: [20, 110], "pg-1": [285, 110], "pg-2": [550, 20], "pg-3": [550, 200] }, ROLE = { client: "application", "pg-1": "primary", "pg-2": "replica", "pg-3": "replica" };
function topology(f, side, t) {
  const state = side === "o" ? original : copy, seen = side === "o" ? "before-fork" : "fork-initial";
  const up = side === "o" || (t >= start(f, "checking") && t < f.removalMs), port = Object.fromEntries(f.looks[seen].connections.map(([app, , p]) => [app, p]));
  const line = (x1, y1, x2, y2, app, ends, lx, ly, what) => {
    if (!up) return "";
    const closed = side === "o" && ends.some((m) => state(f, m, t)[1] !== "");
    return `<path class="link${closed ? " closed" : ""}" d="M${x1} ${y1}L${x2} ${y2}"/><text class="m" x="${lx}" y="${ly}" font-size="14" text-anchor="middle">:${port[app]}</text><text class="q" x="${lx}" y="${ly + 17}" font-size="13" text-anchor="middle">${what}</text>`;
  };
  const boxes = MEMBERS.map((m) => {
    const [x, y] = PLACE[m], [text, kind] = state(f, m, t);
    return `<g class="${kind}"><rect class="box" x="${x}" y="${y}" width="190" height="86" rx="8"/><text x="${x + 14}" y="${y + 27}" font-size="18" font-weight="650">${m}</text><text class="q" x="${x + 176}" y="${y + 27}" font-size="14" text-anchor="end">${ROLE[m]}</text><text x="${x + 14}" y="${y + 62}" font-size="14.5">${text}</text></g>`;
  }).join("");
  const label = MEMBERS.map((m) => `${m}: ${state(f, m, t)[0]}`).join(", ");
  return `<svg viewBox="12 12 736 282" role="img" aria-label="${side === "o" ? "Original group" : "Fork"}. ${label}">` +
    line(210, 134, 285, 134, "parallax-writer", ["client", "pg-1"], 247, 104, "writer") + line(210, 172, 285, 172, "parallax-idle", ["client", "pg-1"], 247, 192, "idle") +
    line(475, 134, 550, 74, "pg-2", ["pg-1", "pg-2"], 478, 74, "WAL") + line(475, 172, 550, 232, "pg-3", ["pg-1", "pg-3"], 478, 232, "WAL") + boxes + "</svg>";
}
function look(f, side, t) {
  const name = last(f, side === "o" ? ["before-fork", "original-initial", "original-after"] : ["fork-initial", "fork-after"], t), l = f.looks[name];
  const row = (h, of) => `<span class="h">${h}</span>` + SERVERS.map((s) => `<span class="v">${l ? of(s) : "–"}</span>`).join("");
  let when = l ? `PostgreSQL, last read ${l.ms < 0 ? "just before the command" : `at ${sec(l.ms)}, ${LOOKS[name]}`}` : "PostgreSQL, not read yet";
  if (side === "f" && t >= gone(f)) when = `Removed at ${sec(gone(f))}. PostgreSQL was last read at ${sec(l.ms)}`;
  return `<div class="look"><span class="when">${when}</span><span class="h"></span>${SERVERS.map((s) => `<span class="h">${s}</span>`).join("")}` +
    row("Rows", (s) => n(l.rows[s].count)) + row("Gaps, repeats", (s) => `${l.rows[s].gaps}, ${l.rows[s].repeats}`) + row("Test table", (s) => (l.table[s].exists ? `${l.table[s].rowCount} rows` : "dropped")) + "</div>";
}
const span = (x, a, b, y, h, fill, title, extra = "") => `<rect x="${x(a)}" y="${y}" width="${Math.max(x(b) - x(a) - 1.5, 1.5)}" height="${h}" rx="2" fill="${fill}" ${extra} data-tip="${esc(title)}"/>`;
/** The whole operation, as it was recorded. */
function overview(f) {
  const W = 1000, L = 82, to = end(f) + 100, x = (t) => L + (Math.max(t, 0) / to) * (W - L - 8), pausedFrom = Math.min(...MEMBERS.map((m) => f.members[m].pauseAsked)), pausedTo = Math.max(...MEMBERS.map((m) => f.members[m].running));
  const active = start(f, "checking"), made = Math.min(...MEMBERS.map((m) => f.members[m].forkMade));
  let s = "";
  for (let t = 0; t <= to; t += 1000) s += `<path d="M${x(t)} 14V166" stroke="var(--line)"/><text class="q" x="${x(t)}" y="186" font-size="13" text-anchor="middle">${t / 1000}${t === 0 ? " s" : ""}</text>`;
  s += `<text x="0" y="37" font-size="14">Originals</text>` + span(x, 0, pausedFrom, 20, 26, "var(--orig)", "Running") + span(x, pausedFrom, pausedTo, 20, 26, "var(--orig-wash)", `Paused ${ms(f.times[0])}, from the first request to the last one seen running`, 'stroke="var(--orig)"') + span(x, pausedTo, end(f), 20, 26, "var(--orig)", "Running");
  s += `<text x="${(x(pausedFrom) + x(pausedTo)) / 2}" y="38" font-size="14" font-weight="650" text-anchor="middle">${f.times[0] > 2000 ? "paused " : ""}${ms(f.times[0])}</text><text x="${x(pausedTo) + 10}" y="38" font-size="14" style="fill:#fff" font-weight="600">running again</text>`;
  s += `<text x="0" y="81" font-size="14">Fork</text>` + span(x, made, active, 64, 26, "var(--fork-wash)", "Created, then started and activated", 'stroke="var(--fork)"') + span(x, active, f.removalMs, 64, 26, "var(--fork)", "All four agents active") + span(x, f.removalMs, gone(f), 64, 26, "var(--fork-wash)", `Removed in ${ms(f.times[4])}`, 'stroke="var(--fork)"');
  s += `<text x="${x(made) + 8}" y="82" font-size="14">starting</text><text x="${x(active) + 8}" y="82" font-size="14" style="fill:#fff" font-weight="600">active ${sec(active)}, checked ${sec(f.times[3])}</text><text x="${x(gone(f)) + 6}" y="82" font-size="14">removed</text>`;
  s += `<text x="0" y="127" font-size="14">Readings</text>`;
  for (const [name, l] of Object.entries(f.looks)) {
    const c = name.startsWith("fork") ? "var(--fork)" : "var(--orig)";
    s += `<circle cx="${x(l.ms)}" cy="122" r="7" fill="${c}" stroke="var(--panel)" stroke-width="2" data-tip="${esc(`${name.startsWith("fork") ? "Fork" : "Originals"}, ${LOOKS[name]}: ${n(l.rows["pg-1"].count)} rows on pg-1`)}"/>`;
  }
  s += `<text class="q" x="${x(0) + 12}" y="153" font-size="13">originals</text><text class="q" x="${x(f.looks["fork-initial"].ms)}" y="153" font-size="13" text-anchor="middle">fork</text><text class="q" x="${x(f.looks["fork-after"].ms)}" y="153" font-size="13" text-anchor="middle">fork</text><text class="q" x="${x(end(f))}" y="153" font-size="13" text-anchor="end">originals, twice</text>`;
  return `<svg viewBox="0 0 ${W} 194" role="img" aria-label="Timeline of the whole operation" data-from="${L}" data-to="${W - 8}" data-ms="${to}">${s}<path class="head1" d="M0 8V166" stroke="var(--ink)" stroke-width="2"/></svg>`;
}
/** The part around the pause, machine by machine. */
function pauseChart(f) {
  const W = 660, L = 66, a = Math.floor((start(f, "arming") - 30) / 100) * 100, b = Math.ceil((start(f, "released") + 30) / 100) * 100, x = (t) => L + ((t - a) / (b - a)) * (W - L - 8), step = b - a > 3000 ? 1000 : 250;
  let s = "";
  for (let t = Math.ceil(a / step) * step; t <= b; t += step) s += `<path d="M${x(t)} 8V152" stroke="var(--line)"/><text class="q" x="${x(t)}" y="172" font-size="13" text-anchor="middle">${(t / 1000).toFixed(2)}</text>`;
  MEMBERS.forEach((m, i) => {
    const at = f.members[m], y = 14 + i * 35;
    s += `<text x="0" y="${y + 17}" font-size="14">${m}</text><path d="M${x(at.gateClosed)} ${y + 12}H${x(at.gateOpen)}" stroke="var(--ink2)" stroke-width="2"/><path d="M${x(at.gateClosed)} ${y + 5}v14M${x(at.gateOpen)} ${y + 5}v14" stroke="var(--ink2)" stroke-width="2"/>` +
      span(x, at.pauseAsked, at.running, y, 24, "var(--orig-wash)", `${m}: pause asked to seen running, ${ms(at.running - at.pauseAsked)}`, 'stroke="var(--orig)"') + span(x, at.pointAsked, at.pointReady, y + 5, 14, "var(--orig)", `${m}: capture asked to point ready, ${ms(at.pointReady - at.pointAsked)}`);
  });
  return `<svg viewBox="0 0 ${W} 180" role="img" aria-label="The pause of each original" data-from="${L}" data-to="${W - 8}" data-start="${a}" data-ms="${b - a}">${s}<path class="head1" d="M0 4V152" stroke="var(--ink)" stroke-width="2"/></svg>`;
}
const viewFork = () => {
  const f = fork();
  return `<div class="lead"><h1>One command forks four running machines, with the connections between them</h1></div>
  <div class="two"><section class="panel side o"><div class="head"><h2>Original group</h2><span class="quiet">its own network</span></div><div class="topo" id="to"></div><div id="lo"></div></section>
  <section class="panel side f"><div class="head"><h2>Fork</h2><span class="quiet">a network of its own, no way out</span></div><div class="topo" id="tf"></div><div id="lf"></div></section></div>
  <section class="panel play"><button id="play">Play</button><button class="alt" id="speed" title="Speed of the replay">1×</button><input type="range" id="scrub" min="-300" max="${Math.ceil(end(f))}" step="10" aria-label="Time in the recorded operation"><output id="clock"></output><span class="now" id="now"></span></section>
  <div class="wide"><section class="panel"><h2>The whole operation</h2>${overview(f)}</section>
  <section class="panel"><h2>The pause, by machine</h2>${pauseChart(f)}<p class="quiet">Pale: paused. Solid: being captured. Thin line: gate for TCP closed.</p></section></div>`;
};
function drawFork() {
  if (pick.view !== "fork") return;
  const f = fork(), t = pick.t;
  $("#to").innerHTML = topology(f, "o", t); $("#lo").innerHTML = look(f, "o", t); $("#tf").innerHTML = topology(f, "f", t); $("#lf").innerHTML = look(f, "f", t);
  $("#scrub").value = t; $("#clock").textContent = sec(t); $("#now").textContent = phase(f, t); $("#play").textContent = pick.playing ? "Stop" : t >= end(f) ? "Play again" : "Play"; $("#speed").textContent = pick.speed + "×";
  for (const svg of document.querySelectorAll("svg[data-ms]")) {
    const { from, to, start: a = 0, ms: all } = svg.dataset, p = (t - a) / all, head = $(".head1", svg);
    head.style.display = p < 0 || p > 1 ? "none" : ""; head.setAttribute("transform", `translate(${Number(from) + p * (to - from)} 0)`);
  }
}

const NAMES = { "parallax-writer": ["Client, writing", "client → pg-1"], "parallax-idle": ["Client, idle session", "client → pg-1"], "pg-2": ["Replication", "pg-2 → pg-1"], "pg-3": ["Replication", "pg-3 → pg-1"] };
function viewConnections() {
  const f = fork(), base = f.looks["before-fork"].connections, order = ["parallax-writer", "parallax-idle", "pg-2", "pg-3"];
  const kept = (look, app) => same(f.looks[look].connections.find((c) => c[0] === app), base.find((c) => c[0] === app)) ? yes("same") : no("changed");
  const rows = order.map((app) => {
    const [, pid, port, began] = base.find((c) => c[0] === app), [what, way] = NAMES[app];
    return `<tr><td><b>${what}</b><br><span class="mono quiet">${way}</span></td><td class="mono num">${pid}</td><td class="mono num">${port}</td><td class="mono">${began.slice(11, -1)}</td><td class="group" style="--c:var(--fork)">${kept("fork-initial", app)}</td><td>${kept("fork-after", app)}</td><td class="group" style="--c:var(--orig)">${kept("original-initial", app)}</td><td>${kept("original-after", app)}</td></tr>`;
  }).join("");
  const wal = (names, mark, c, title) => `<section class="panel side ${c}"><h2>${title}</h2><div class="scroll"><table><tr><th>Read</th>${SERVERS.map((s) => `<th class="num">${s}</th>`).join("")}<th>Replicas</th></tr>${names.map((k) => {
    const l = f.looks[k];
    return `<tr><td>${LOOKS[k]}</td>${SERVERS.map((s) => `<td class="num">${n(l.rows[s].count)} rows<br><span class="mono quiet">${l.wal[s]}</span></td>`).join("")}<td>${l.replicasStreaming.every(Boolean) ? yes("both streaming") : no("not streaming")}</td></tr>`;
  }).join("")}</table></div><p class="quiet">A mark written ${c === "f" ? "in the fork" : "to the originals"} at <span class="mono">${mark}</span> was replayed by both replicas.</p></section>`;
  return `<div class="lead"><h1>The fork wakes up inside the same four TCP connections</h1><p>PostgreSQL shows who is connected, from which port and since when. A client that had connected again would have another port and another start time.</p></div>
  <section class="panel scroll"><table class="id"><tr><th>Connection</th><th class="num">Server process</th><th class="num">Client port</th><th>Connected at (UTC)</th><th>Fork, first reading</th><th>Fork, after migration</th><th>Original, fork removed</th><th>Original, at the end</th></tr>${rows}</table></section>
  <div class="two">${wal(["before-fork", "original-initial", "original-after"], f.wal.originalMark, "o", "Replication in the original")}${wal(["fork-initial", "fork-after"], f.wal.forkMark, "f", "Replication in the fork")}</div>`;
}

function viewMigration() {
  const f = fork(), a = f.looks["original-after"], b = f.looks["fork-after"], was = f.looks["before-fork"].table["pg-1"], reached = (v) => (v === "blocked" ? cut("no answer") : v === "connected" ? yes("connected") : no(v));
  const table = (l) => `<table><tr><th>Server</th><th>Test table</th><th>Checksum (MD5)</th></tr>${SERVERS.map((s) => { const x = l.table[s]; return `<tr><td class="mono">${s}</td><td>${x.exists ? `<b>${x.rowCount} rows</b>` : "<b>gone</b>"}</td><td class="mono">${x.checksum ?? "–"} ${x.exists ? (x.checksum === was.checksum ? yes("as before") : no("changed")) : ""}</td></tr>`; }).join("")}</table>`;
  const marks = (l, side) => (SERVERS.every((s) => l.marks[s][side]) ? "on all three servers" : SERVERS.some((s) => l.marks[s][side]) ? "on some servers" : "nowhere");
  const m = f.migration, rows = a.rows["pg-1"];
  return `<div class="lead big"><h1>The migration destroys the table in the fork. The original keeps all of it</h1></div>
  <div class="two"><section class="panel side o"><div class="head"><h2>Original</h2><span class="quiet">read at ${sec(a.ms)}, after the fork was removed</span></div><div class="scroll">${table(a)}</div></section>
  <section class="panel side f"><div class="head"><h2>Fork</h2><span class="quiet">read at ${sec(b.ms)}, after the migration</span></div><div class="scroll">${table(b)}</div></section></div>
  <div class="two"><section class="panel"><h2>What was run in the fork</h2><ol class="steps">
    <li><code>ALTER TABLE sacrificial_data ADD COLUMN migrated_note …</code>${m.addedColumn ? yes("done") : no("not done")}</li><li><code>UPDATE sacrificial_data SET amount = amount + 1000 …</code>${yes(`${m.rewrittenRows} rows rewritten`)}</li><li><code>DROP TABLE sacrificial_data</code>${m.dropped ? yes("done") : no("not done")}</li></ol></section>
  <section class="panel"><h2>The original went on working</h2><p class="ink">Its client had written ${n(f.looks["before-fork"].rows["pg-1"].count)} rows before the fork and ${n(rows.count)} at the end, through the same connection: ${rows.gaps} missing, ${rows.repeats} repeated, ${rows.wrongValues} with a wrong value.</p></section></div>
  <div class="two"><section class="panel"><h2>Who the fork can reach</h2><table>
    <tr><td>Its own <span class="mono">pg-1</span>, from two of its machines</td><td>${f.isolation.withinFork.every((v) => v === "connected") ? yes("connected") : no("not connected")}</td></tr>
    <tr><td>The four originals</td><td>${same([...new Set(f.isolation.originals)], ["blocked"]) ? cut("no answer from any") : no(f.isolation.originals.join(", "))}</td></tr>
    <tr><td>The internet</td><td>${reached(f.isolation.internet)}</td></tr></table></section>
  <section class="panel"><h2>Two histories</h2><table><tr><th>A mark written to</th><th>is in the original</th><th>is in the fork</th></tr>
    <tr><td>the original, while the fork ran</td><td>${marks(a, "original")}</td><td>${marks(b, "original")}</td></tr><tr><td>the fork</td><td>${marks(a, "fork")}</td><td>${marks(b, "fork")}</td></tr></table></section></div>`;
}

function bars(column, color, title, top, note) {
  const forks = session().forks, W = 1000, H = 190, L = 58, B = 26, slot = (W - L) / forks.length, w = Math.min(24, slot * 0.6), y = (v) => H - B - (v / top) * (H - B - 18), step = top > 8000 ? 5000 : 1000, median = session().figures.median[column];
  let s = "";
  for (let v = 0; v <= top; v += step) s += `<path d="M${L} ${y(v)}H${W}" stroke="${v ? "var(--line)" : "var(--axis)"}"/><text class="q" x="${L - 8}" y="${y(v) + 5}" font-size="13" text-anchor="end">${n(v)}</text>`;
  const most = forks.reduce((i, f, k) => (f.times[column] > forks[i].times[column] ? k : i), 0);
  forks.forEach((f, i) => {
    const v = f.times[column], x = L + slot * i + (slot - w) / 2, r = 4, h = y(0) - y(v), tip = esc(`Fork ${f.fork}: ${ms(v)}`);
    s += `<rect class="hit" x="${L + slot * i}" y="10" width="${slot}" height="${H - B - 10}" data-tip="${tip}" tabindex="0"/><path class="bar" d="M${x} ${y(0)}v${-(h - r)}q0 ${-r} ${r} ${-r}h${w - 2 * r}q${r} 0 ${r} ${r}v${h - r}z" pointer-events="none"/><text class="q" x="${x + w / 2}" y="${H - 6}" font-size="13" text-anchor="middle">${f.fork}</text>`;
    if (i === most) s += `<text x="${x + w + 6}" y="${y(v) + 13}" font-size="14" font-weight="600">${n(Math.round(v))}</text>`;
  });
  s += `<path d="M${L} ${y(median)}H${W}" stroke="var(--ink2)" stroke-width="1.5" stroke-dasharray="6 4"/><text x="${W}" y="${y(median) - 7}" font-size="14" font-weight="600" text-anchor="end" stroke="var(--panel)" stroke-width="5" paint-order="stroke">median ${n(Math.round(median))}</text>`;
  return `<section class="panel" style="--c:var(${color})"><h2>${title}</h2><p>${note}</p><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${title}, by fork; the numbers are in the table below">${s}</svg></section>`;
}
function viewResults() {
  const s = session(), forks = s.forks, median = s.figures.median, names = Object.keys(forks[0].checks), passed = forks.filter((f) => f.passed).length;
  const tile = (label, value, more, hero = "") => `<div class="panel tile ${hero}"><span>${label}</span><strong>${value}</strong><span class="quiet">${more}</span></div>`;
  const B = E.sessions.b, A = E.sessions.a, day = (x) => x.slice(0, 16).replace("T", " ");
  return `<div class="lead"><h1>${s.streak} live forks in a row, none failed</h1></div>
  <div class="tiles">${tile("Consecutive successful forks", `${s.streak} of ${forks.length}`, `${names.length} mandatory checks each`, "hero")}${tile("Originals paused, median", ms(median[0]), `longest ${ms(s.figures.max[0])}, the first fork`)}${tile("Command to checked fork, median", sec(median[3]), `longest ${sec(s.figures.max[3])}, the first fork`)}${tile("Removal, median", sec(median[4]), forks.every((f) => f.inventorySameAfterRemoval) ? "nothing left behind by any fork" : "something was left behind")}</div>
  <div class="two">${bars(0, "--orig", "Originals paused, ms", 5000, "From the first pause request to the last original seen running.")}${bars(3, "--fork", "Command to checked fork, ms", 15000, "Includes about 4.6 s of PostgreSQL and isolation checks.")}</div>
  <div class="wide"><section class="panel scroll"><h2>Every check of every fork</h2><table class="matrix"><tr><th></th>${forks.map((f) => `<th>${f.fork}</th>`).join("")}</tr>${names.map((c) => `<tr><th>${c}</th>${forks.map((f) => `<td>${f.checks[c] ? "✓" : no("")}</td>`).join("")}</tr>`).join("")}</table></section>
  <section class="panel"><h2>All live sessions of the coordinator</h2><div class="scroll"><table><tr><th>Began (UTC)</th><th>Session</th><th class="num">Forks</th><th>Result</th></tr>
    <tr><td class="mono">${day(E.firstSession.startedAt)}</td><td>A, first</td><td class="num">${E.firstSession.attempts}</td><td>${no("not passed")}</td></tr>
    <tr><td class="mono">${day(A.forks[0].startedAt)}</td><td>A, second</td><td class="num">${A.forks.length}</td><td>${yes(`${A.streak} in a row`)}</td></tr>
    <tr><td class="mono">${day(B.forks[0].startedAt)}</td><td>B</td><td class="num">${B.forks.length}</td><td>${yes(`${B.streak} in a row`)}</td></tr></table></div>
    <p class="quiet">${esc(E.firstSession.why)}</p><p style="margin-top:.7rem">One cloud VM with nested virtualization and ten rows a second. A prototype's demonstration, not a reliability figure.</p>
    <details style="margin-top:.7rem"><summary>Times as a table</summary><div class="scroll"><table><tr><th>Fork</th>${["Paused", "Capture", "Active", "Checked", "Removal"].map((c) => `<th class="num">${c}</th>`).join("")}</tr>${forks.map((f) => `<tr><td>${f.fork}</td>${f.times.map((v) => `<td class="num">${n(Math.round(v))}</td>`).join("")}</tr>`).join("")}${["median", "mean", "p95", "max"].map((k) => `<tr><td><b>${k}</b></td>${s.figures[k].map((v) => `<td class="num"><b>${n(Math.round(v))}</b></td>`).join("")}</tr>`).join("")}</table></div></details></section></div>`;
}

function viewHow() {
  const f = fork(), took = (a, b) => ms(start(f, b) - start(f, a));
  const layer = (ours, name, small, text) => `<div class="layer${ours ? " ours" : ""}"><b>${name}<small>${small}</small></b><span>${text}</span></div>`;
  const row = (what, virtax, ours, time) => `<tr><td>${what}</td><td>${virtax}</td><td>${ours}</td><td class="num mono">${time}</td></tr>`;
  return `<div class="lead"><h1>Virtax forks a machine. Parallax makes a group of them one branch</h1></div>
  <div class="two"><section class="panel"><h2>From command to machine</h2><div class="stack" style="margin-top:.7rem">
    ${layer(true, "parallax", "ours", "One command for the group: <code>parallax fork pg --name try-migration</code>")}
    ${layer(true, "Coordinator", "ours, TypeScript", "Plans addresses, sets the order across machines, keeps a journal it can recover from, puts the originals first when something fails")}
    ${layer(false, "Virtax TypeScript SDK", "Virtax 0.1.19", "Every request to the cluster, and every call to an agent, goes through it")}
    ${layer(false, "Virtax control plane, workers", "Virtax", "Pause, capture, copy on write disks, networks, starting a machine from a point")}
    ${layer(true, "Parallax agent, in every machine", "ours, Rust and eBPF", "Runs as a Virtax guest service. Holds TCP while the group is captured. In the fork it translates inherited connections, and only those, to the new addresses")}
    ${layer(false, "PostgreSQL and its client", "unchanged", "They still see the old addresses and the connections they had")}
  </div></section>
  <section class="panel"><h2>Who does what, step by step</h2><div class="scroll"><table class="who"><tr><th>Step</th><th>Virtax</th><th>Parallax</th><th class="num">Took</th></tr>
    ${row("Arm", "forwards the call to the guest service", "closes a gate for TCP, lists connections, compares both ends", took("arming", "armed"))}
    ${row("Pause", "pauses a machine", "waits for all four before any capture", took("pausing", "paused"))}
    ${row("Capture", "makes a point: memory, processors, disks", "while all four are paused", took("capturing", "captured"))}
    ${row("Resume", "resumes a machine", "sees all four run, then opens the gates", took("resuming", "released"))}
    ${row("Create", "copies disks, starts machines from points", "one new network, planned addresses", took("copying", "activating"))}
    ${row("Activate", "tells the agent by a lifecycle hook that it woke up in a fork", "translates inherited connections", took("activating", "checking"))}
  </table></div><p class="quiet" style="margin-top:.6rem">Times between recorded states of the fork chosen above. They include writing the journal.</p></section></div>`;
}

// ---------------------------------------------------------------- the page

const DRAW = { fork: viewFork, connections: viewConnections, migration: viewMigration, results: viewResults, how: viewHow };
function show() {
  const f = fork(), s = pick.session.toUpperCase();
  $("#nav").innerHTML = VIEWS.map(([id, name]) => `<a href="#${id}"${id === pick.view ? ' aria-current="page"' : ""}>${name}</a>`).join("");
  const of = pick.view === "results" ? `all ${session().forks.length} forks` : `fork ${f.fork} of ${session().forks.length}`;
  $("#record").innerHTML = `<b>Recorded evidence, not live</b><span>Live session ${s === "A" ? "A, the second," : s} of 28 December 2026, ${of}</span><span>Commit <span class="mono">${E.commit}</span></span>`;
  $("#view").innerHTML = DRAW[pick.view]();
  drawFork();
}
function go() {
  const id = location.hash.slice(1);
  pick.view = VIEWS.some(([v]) => v === id) ? id : "fork"; pick.playing = false;
  show();
}
let before = 0;
function tick(now) {
  if (!pick.playing) return;
  pick.t = Math.min(pick.t + (now - before) * pick.speed, end(fork())); before = now;
  if (pick.t >= end(fork())) pick.playing = false;
  drawFork();
  requestAnimationFrame(tick);
}
function play() {
  if (pick.view !== "fork") return;
  pick.playing = !pick.playing;
  if (pick.playing) { if (pick.t >= end(fork())) pick.t = -300; before = performance.now(); requestAnimationFrame(tick); } else drawFork();
}
const select = $("#which");
select.innerHTML = [["b", "Session B"], ["a", "Session A, second"]].map(([id, name]) => `<optgroup label="${name}">${E.sessions[id].forks.map((f) => `<option value="${id}-${f.fork}">${id.toUpperCase()}, fork ${f.fork}</option>`).join("")}</optgroup>`).join("");
select.value = `${pick.session}-${pick.fork}`;
select.addEventListener("change", () => { const [s, k] = select.value.split("-"); Object.assign(pick, { session: s, fork: Number(k), t: -300, playing: false }); show(); });
document.addEventListener("click", (e) => {
  if (e.target.id === "play") play();
  if (e.target.id === "speed") { pick.speed = { 1: 0.5, 0.5: 0.25, 0.25: 1 }[pick.speed]; drawFork(); }
});
document.addEventListener("input", (e) => { if (e.target.id === "scrub") { pick.playing = false; pick.t = Number(e.target.value); drawFork(); } });
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.target.matches("select, input")) return;
  if (e.key >= "1" && e.key <= "5") location.hash = VIEWS[e.key - 1][0];
  else if (e.key === " " && !e.target.matches("button, summary, a")) { e.preventDefault(); play(); }
  else if (e.key === "0") { pick.t = -300; pick.playing = false; drawFork(); }
  else if (e.key === "f") document.documentElement.classList.toggle("film");
  else if (e.key === "t") document.documentElement.dataset.theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
});
const tip = document.body.appendChild(Object.assign(document.createElement("div"), { className: "tip", hidden: true }));
const point = (target, x, y) => { const text = target?.dataset?.tip; tip.hidden = !text; if (text) { tip.textContent = text; tip.style.left = Math.min(x + 14, innerWidth - tip.offsetWidth - 8) + "px"; tip.style.top = Math.min(y + 14, innerHeight - tip.offsetHeight - 8) + "px"; } };
document.addEventListener("pointermove", (e) => point(e.target, e.clientX, e.clientY));
document.addEventListener("focusin", (e) => { const r = e.target.getBoundingClientRect(); point(e.target, r.left, r.top); });
addEventListener("hashchange", go);
pick.t = query.has("t") ? Number(query.get("t")) : -300;
go();
