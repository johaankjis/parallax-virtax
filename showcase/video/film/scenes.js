"use strict";
/* The scenes of the video that are drawn, not recorded: cards, the diagram of how it works, and the chart of the 20 forks.
   seek(ms) draws a moment, so render.mjs can take it frame by frame. Open scenes.html#diagram to watch one: opening, group, diagram, chart or end.
   The chart's numbers come from the dashboard's data.js. The diagram has no numbers and says that it is a diagram. */
const E = window.EVIDENCE, svg = document.querySelector("#s");
const O = "var(--orig)", F = "var(--fork)", INK = "var(--ink)", Q = "var(--ink2)", P = "var(--panel)", LINE = "var(--axis)";
const on = (t, from, ms = 500) => { const x = Math.min(Math.max((t - from) / ms, 0), 1); return x * x * (3 - 2 * x); };
const mix = (a, b, x) => a + (b - a) * x;
const g = (o, s, more = "") => (o <= 0 ? "" : `<g opacity="${o.toFixed(3)}" ${more}>${s}</g>`);
const text = (x, y, s, size = 30, o = {}) => `<text x="${x}" y="${y}" font-size="${size}" font-weight="${o.w ?? 400}" text-anchor="${o.a ?? "start"}" style="fill:${o.c ?? INK}" class="${o.m ? "m" : ""}">${s}</text>`;
const box = (x, y, w, h, c = LINE, fill = P, o = {}) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="${fill}" stroke="${c}" stroke-width="${o.s ?? 3}" ${o.d ? `stroke-dasharray="${o.d}"` : ""}/>`;
const line = (x1, y1, x2, y2, c = LINE, o = {}) => `<path d="M${x1} ${y1}L${mix(x1, x2, o.p ?? 1)} ${mix(y1, y2, o.p ?? 1)}" stroke="${c}" stroke-width="${o.s ?? 4}" fill="none" stroke-linecap="round" ${o.d ? `stroke-dasharray="${o.d}"` : ""}/>`;
const dot = (x, y, r, c, fill = P) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}" stroke="${c}" stroke-width="5"/>`;
const mark = (x, y, k) => `<g transform="translate(${x} ${y}) scale(${k})" fill="none" stroke-width="2.4"><path stroke="${O}" d="M6 3v22"/><path stroke="${F}" d="M6 17c0-6 14-3 14-14"/><circle stroke="${O}" fill="var(--page)" cx="6" cy="17" r="3"/><circle stroke="${F}" fill="var(--page)" cx="20" cy="4" r="3"/></g>`;

// Four machines and their four connections, in a frame of 760 by 380.
const AT = { client: [0, 140], "pg-1": [270, 140], "pg-2": [540, 30], "pg-3": [540, 250] };
const WIRES = [["client", 35, "pg-1", 35], ["client", 75, "pg-1", 75], ["pg-1", 35, "pg-2", 55], ["pg-1", 75, "pg-3", 55]];
const wires = (x, y, c, d) => WIRES.map(([a, ya, b, yb]) => line(x + AT[a][0] + 200, y + AT[a][1] + ya, x + AT[b][0], y + AT[b][1] + yb, c, { d })).join("");
const machines = (x, y, c, under = () => "", fill = P) => Object.entries(AT).map(([m, [dx, dy]]) => box(x + dx, y + dy, 200, 110, c, fill) + text(x + dx + 20, y + dy + 44, m, 30, { w: 650 }) + under(m, x + dx, y + dy)).join("");

function opening(t) {
  const card = on(t, 200, 600) * (1 - on(t, 2500, 400)), s = on(t, 2900);
  return g(card, mark(520, 335, 6.5) + text(730, 470, "Parallax", 130, { w: 700 }) + text(960, 610, "Fork your infrastructure, not just your code.", 52, { a: "middle" }) + text(960, 690, "Stateful distributed infrastructure branching, built on Virtax", 32, { a: "middle", c: Q }))
    + g(s, text(120, 170, "Your code", 44, { w: 650 }) + text(120, 225, "git branch try-migration", 30, { m: 1, c: Q })
      + line(180, 340, 180, 860, O, { s: 8, p: on(t, 3000, 1000) }) + [400, 540, 680, 820].map((y, i) => g(on(t, 3200 + i * 200, 300), dot(180, y, 15, O))).join("")
      + `<path d="M180 680C180 560 420 620 420 440" pathLength="1" stroke="${F}" stroke-width="8" fill="none" stroke-dasharray="${on(t, 4200, 800)} 2"/>` + g(on(t, 4900), dot(420, 430, 15, F) + text(455, 440, "try-migration", 28, { m: 1, c: F })) + g(on(t, 3900), text(215, 830, "main", 28, { m: 1, c: O })))
    + g(on(t, 6000), line(800, 130, 800, 940, "var(--line)", { s: 3 }) + text(920, 170, "The system it runs on", 44, { w: 650 }) + text(920, 225, "live memory, disks, established TCP connections", 30, { c: Q }) + wires(950, 330, O) + machines(950, 330, O))
    + g(on(t, 9800), box(950, 780, 740, 110, INK, P) + text(1320, 847, "Live state is much harder to reproduce.", 31, { a: "middle", w: 600 }));
}

const ROLES = { client: ["application", "keeps writing"], "pg-1": ["primary", "takes the writes"], "pg-2": ["replica", "streams a copy"], "pg-3": ["replica", "streams a copy"] };
function group(t) {
  const X = 170, Y = 300, G = { client: [0, 190], "pg-1": [580, 190], "pg-2": [1200, 20], "pg-3": [1200, 360] }, W = 380, H = 170, wire = on(t, 9800, 900);
  let s = `<rect width="1920" height="66" fill="var(--bar)"/>` + text(40, 43, "Diagram: the system that is forked in this video", 26, { w: 600, c: "var(--bar-ink)" });
  s += text(170, 180, t < 9800 ? "Four virtual machines run one PostgreSQL system" : t < 14300 ? "Four established TCP connections between them" : "A fork has to reproduce all of this, consistently", 50, { w: 700 });
  const pair = [["client", 55, "pg-1", 55], ["client", 115, "pg-1", 115], ["pg-1", 55, "pg-2", 85], ["pg-1", 115, "pg-3", 85]];
  s += g(wire, pair.map(([a, ya, b, yb]) => line(X + G[a][0] + W, Y + G[a][1] + ya, X + G[b][0], Y + G[b][1] + yb, O, { s: 7, p: wire })).join("") + text(X + 480, Y + 232, "writes", 24, { a: "middle", c: Q }) + text(X + 480, Y + 338, "idle session", 24, { a: "middle", c: Q }) + text(X + 1000, Y + 105, "replication", 24, { a: "middle", c: Q }) + text(X + 1000, Y + 455, "replication", 24, { a: "middle", c: Q }));
  Object.entries(G).forEach(([m, [dx, dy]], i) => { const x = X + dx, y = Y + dy; s += g(on(t, 500 + [3, 1, 2, 2.4][i] * 1700, 600), box(x, y, W, H, O, P, { s: 4 }) + text(x + 28, y + 62, m, 44, { w: 700 }) + text(x + 28, y + 105, ROLES[m][0], 29, { c: O, w: 650 }) + text(x + 28, y + 143, ROLES[m][1], 25, { c: Q })); });
  return s + ["Memory", "Disks", "Network", "Open connections"].map((w, i) => g(on(t, 14600 + i * 500, 400), box(170 + i * 400, 910, 370, 90, INK) + text(355 + i * 400, 967, w, 32, { a: "middle", w: 650 }))).join("");
}

const STEPS = [[0, "1", "Pause the group, capture it, resume it", "Parallax pauses all four machines, captures them while they are paused, then resumes the originals."],
  [9200, "2", "Parallax coordinates the connected group", "Our TypeScript coordinator decides the order, the new addresses, and what is undone if a step fails."],
  [12900, "3", "The fork starts on a network of its own", "Virtax restores the machines. Its guest service lifecycle tells our Rust agent in each one."],
  [17400, "4", "Inherited connections, new addresses", "Our eBPF classifiers translate the group's internal IPv4 TCP connections. PostgreSQL is not modified."]];
function diagram(t) {
  const L = [90, 400], R = [1080, 400], paused = on(t, 1800, 300) * (1 - on(t, 6200, 400)), shot = on(t, 3000, 2200), hook = on(t, 14800, 900), agent = on(t, 9400), made = on(t, 13100, 900), wire = on(t, 17900, 900), theirs = on(t, 3000, 400) * (1 - on(t, 9000, 300)), ours = on(t, 9200, 400) * (1 - on(t, 12800, 300));
  const k = STEPS.findLastIndex(([at]) => t >= at), [at, num, title, words] = STEPS[k];
  const chip = (c, o, label = "agent") => (m, x, y) => g(o, `<rect x="${x + 20}" y="${y + 62}" width="100" height="32" rx="16" fill="${c}"/>` + `<text x="${x + 70}" y="${y + 85}" font-size="21" font-weight="600" text-anchor="middle" style="fill:#fff">${label}</text>`);
  let s = `<rect width="1920" height="66" fill="var(--bar)"/>` + `<text x="40" y="43" font-size="26" font-weight="600" style="fill:var(--bar-ink)">Diagram, not a recording</text>`;
  s += box(90, 110, 740, 92, INK) + text(120, 152, "Parallax coordinator", 31, { w: 650 }) + text(120, 184, "ours, in TypeScript: orchestrates the group", 23, { c: Q });
  s += line(830, 156, 1080, 156, LINE, { s: 4 }) + text(955, 140, "Virtax SDK", 23, { a: "middle", c: Q });
  s += box(1080, 110, 740, 92, LINE, "var(--sunk)") + text(1110, 152, "Virtax", 31, { w: 650 }) + text(1110, 184, "one machine: pause, capture, restore, service lifecycle", 23, { c: Q });
  s += g(theirs, `<rect x="1072" y="102" width="756" height="108" rx="16" fill="none" stroke="${INK}" stroke-width="6"/>`) + g(ours, `<rect x="82" y="102" width="756" height="108" rx="16" fill="none" stroke="${INK}" stroke-width="6"/>`);
  s += text(90, 300, "Original group", 34, { w: 650, c: O }) + g(paused, text(830, 300, "all paused", 28, { a: "end", w: 600 })) + g(on(t, 6500), text(830, 300, "running again", 28, { a: "end", c: Q }));
  s += `<g opacity="${1 - 0.55 * paused}">` + wires(...L, O) + "</g>" + machines(...L, O, chip(O, 0.35 + 0.65 * agent), paused > 0.5 ? "var(--orig-wash)" : P);
  if (shot > 0.01 && t < 7600) s += g(on(t, 2700, 300) * (1 - on(t, 7000)), Object.values(AT).map(([dx, dy]) => `<rect x="${L[0] + dx - 9}" y="${L[1] + dy - 9}" width="218" height="128" rx="15" fill="none" stroke="${INK}" stroke-width="6" pathLength="1" stroke-dasharray="${shot} 2"/>`).join("") + text(460, 830, "captured while all four are paused", 29, { a: "middle", w: 600 }));
  s += g(made, text(1080, 300, "Fork", 34, { w: 650, c: F }) + text(1820, 300, "a network of its own", 26, { a: "end", c: Q }) + wires(...R, F, wire > 0.5 ? "" : "4 12") + machines(...R, F, chip(F, 1)));
  if (hook > 0) s += g(1 - on(t, 17400), Object.values(AT).map(([dx, dy]) => { const x = R[0] + dx + 170, y = R[1] + dy + 78; return `<circle cx="${mix(1450, x, hook)}" cy="${mix(202, y, hook)}" r="11" fill="${INK}"/>`; }).join("") + `<rect x="1265" y="222" width="370" height="42" rx="8" fill="var(--page)"/>` + text(1450, 252, "after-start-from-point", 27, { a: "middle", m: 1 }));
  s += g(wire, box(1080, 768, 740, 76, F) + text(1105, 816, "PostgreSQL sees the old address", 23) + text(1512, 817, "→", 28, { a: "middle", c: F, w: 700 }) + text(1542, 816, "on the wire, the new", 22, { w: 600 }));
  return s + g(on(t, at, 400), box(90, 890, 1730, 130, "var(--line)", P, { s: 2 }) + `<circle cx="160" cy="955" r="34" fill="var(--ink)"/><text x="160" y="967" font-size="34" font-weight="700" text-anchor="middle" style="fill:var(--panel)">${num}</text>` + text(225, 945, title, 36, { w: 650 }) + text(225, 990, words, 27, { c: Q }));
}

function chart(t) {
  const b = E.sessions.b, forks = b.forks, X = 130, W = 1660, B = 860, H = 500, top = 5000, slot = W / forks.length, y = (v) => B - (v / top) * H, median = b.figures.median, each = 330, seen = Math.min(Math.max(Math.floor((t - 600) / each) + 1, 0), forks.length), ok = forks.slice(0, seen).filter((f) => f.passed).length;
  let s = `<rect width="1920" height="66" fill="var(--bar)"/><text x="40" y="43" font-size="26" font-weight="600" style="fill:var(--bar-ink)">Recorded evidence, not live. Session B, 28 December 2026. The bars appear one by one for reading, not in real time</text>`;
  s += text(130, 190, `${ok} of ${forks.length}`, 92, { w: 700 }) + text(130, 234, "consecutive live forks of four machines", 28, { c: Q }) + text(130, 270, `passed, ${Object.keys(forks[0].checks).length} mandatory checks each`, 28, { c: Q });
  s += g(on(t, 7400), text(860, 190, `${Math.round(median[0])} ms`, 72, { w: 700, c: O }) + text(860, 240, "median pause of the originals", 30, { c: Q })) + g(on(t, 9300), text(1390, 190, `${(median[3] / 1000).toFixed(2)} s`, 72, { w: 700, c: F }) + text(1390, 240, "median to a verified fork", 30, { c: Q }));
  s += text(130, 328, "How long the originals were paused, by fork", 28, { w: 600 });
  for (let v = 0; v <= top; v += 1000) s += line(X, y(v), X + W, y(v), v ? "var(--line)" : LINE, { s: 2 }) + text(X - 14, y(v) + 8, v / 1000 + " s", 22, { a: "end", c: Q });
  forks.forEach((f, i) => { const h = (B - y(f.times[0])) * on(t, 600 + i * each, 300), x = X + slot * i + slot * 0.24; if (h > 0) s += `<path d="M${x} ${B}v${-Math.max(h - 5, 0)}q0 -5 5 -5h${slot * 0.52 - 10}q5 0 5 5V${B}z" fill="${O}"/>`; s += text(X + slot * (i + 0.5), B + 34, f.fork, 22, { a: "middle", c: Q }); });
  s += g(on(t, 1100), text(X + slot * 0.85, y(forks[0].times[0]) + 26, `${(forks[0].times[0] / 1000).toFixed(2)} s: the first fork is the slow one`, 26, { w: 600 }));
  s += g(on(t, 8000), line(X, y(median[0]), X + W, y(median[0]), INK, { s: 3, d: "12 9" }) + text(X + W, y(median[0]) - 40, `median ${Math.round(median[0])} ms`, 26, { a: "end", w: 600 }));
  return s + text(130, 980, "One cloud VM, nested virtualization, light load. A prototype's demonstration, not a reliability figure.", 28, { c: Q });
}
const end = (t) => g(on(t, 100, 500), mark(520, 335, 6.5) + text(730, 470, "Parallax", 130, { w: 700 }) + text(960, 610, "Fork your infrastructure, not just your code.", 52, { a: "middle" }) + text(960, 690, "Built on Virtax. A prototype.", 32, { a: "middle", c: Q }) + box(240, 770, 1440, 130, LINE) + text(960, 822, "Source code and reproducible evidence: in the repository linked with this entry", 28, { a: "middle", w: 600 }) + text(960, 870, "python3 docs/evidence/verify.py", 28, { a: "middle", m: 1, c: Q }));

const SCENES = { opening: [opening, 15000], group: [group, 18000], diagram: [diagram, 26000], chart: [chart, 18000], end: [end, 6000] };
let scene = location.hash.slice(1); if (!SCENES[scene]) scene = "opening";
window.seek = (name, t) => { svg.innerHTML = SCENES[name][0](t); };
if (!new URLSearchParams(location.search).has("still")) { const t0 = performance.now(); (function tick(now) { seek(scene, Math.max(now - t0, 0) % (SCENES[scene][1] + 1500)); requestAnimationFrame(tick); })(t0); }
addEventListener("hashchange", () => location.reload());
