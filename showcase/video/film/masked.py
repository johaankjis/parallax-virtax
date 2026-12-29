#!/usr/bin/env python3
"""Makes take.js, what the live scenes are drawn from, out of a take of live/take.mjs:  masked.py TAKE_DIRECTORY FIRST_PAUSED_MS FIRST_UP_MS
Every byte the terminal showed, with its time in seconds. Only IPv4 addresses and machine IDs are covered, by as many dots; nothing is cut, moved or sped up."""
import hashlib, json, re, sys
from pathlib import Path
take, first = Path(sys.argv[1]), [float(x) for x in sys.argv[2:4]]
kept, raw, clock, events = json.loads((take / "take.json").read_text()), (take / "bytes").read_bytes(), 0.0, []
at = raw.index(b"\n") + 1  # `script` begins with a line of its own
for line in (take / "timing").read_text().splitlines():
    wait, size = line.split()[-2:]
    clock += float(wait)
    events.append((clock, raw[at:at + int(size)].decode()))
    at += int(size)
events = [e for e in events if e[0] >= kept["marks"][0]["start"]]  # before that: only the setting up of the shell
text = "".join(s for _, s in events)
hidden = re.sub(r"\b\d{1,3}(?:\.\d{1,3}){3}\b|(?<=mch_)[0-9a-f]{20}", lambda m: re.sub(r"[^.]", "•", m[0]), text)
assert len(hidden) == len(text)
out, i = [], 0
for t, s in events:
    out.append([round(t, 3), hidden[i:i + len(s)]])
    i += len(s)
data = {
    "source": {"bytes": hashlib.sha256(raw).hexdigest(), "stub": kept["stub"], "firstFork": {"paused": first[0], "up": first[1]}},
    "marks": [{"name": m["name"], "start": round(m["start"], 3), "recorded": m["length"]} for m in kept["marks"]],
    "answers": [{"line": a["line"], "asked": round(a["asked"], 3), "answered": round(a["answered"], 3)} for a in kept["answers"]],
    "events": out,
}
Path(__file__).with_name("take.js").write_text("window.TAKE = " + json.dumps(data, ensure_ascii=False, indent=0).replace("[\n", "[").replace(",\n\"", ", \"").replace("\n]", "]") + ";\n")
