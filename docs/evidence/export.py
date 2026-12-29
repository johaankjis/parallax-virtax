"""Made the files beside it from the full evidence, which is not published. Kept to show what was left out and how; it cannot run without that evidence.

python3 docs/evidence/export.py EVIDENCE_OF_SESSION_A EVIDENCE_OF_SESSION_B

Leaves out every machine, disk, point and network ID, every address, and what the requests had in them. Changes no value.
"""
import csv, hashlib, json, os, re, subprocess, sys
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
MANIFESTS = {"a": "921ae28c84402068ca1d23c4143c785ec3f19c5228637d7dd70fb59540a09ab0", "b": "3710a012b8c815700ac4106f5c9352df1c3ba316bb328062adcd7736a47a0361"}
SECRET = re.compile(r"(mch|dsk|pnt|net)_[0-9a-f]|op-[0-9a-f]{6}|\d+\.\d+\.\d+\.\d+")
lines = lambda path: [json.loads(line) for line in open(path) if line.strip()]
at = lambda text: datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp() * 1000

for name, source in zip("ab", sys.argv[1:3], strict=True):
    assert hashlib.sha256(open(f"{source}/MANIFEST.sha256", "rb").read()).hexdigest() == MANIFESTS[name], source
    subprocess.run(["sha256sum", "--quiet", "-c", "MANIFEST.sha256"], cwd=source, check=True)
    rows, forks = [], []
    for a in lines(f"{source}/attempts.jsonl"):
        n = a["attempt"]
        events = lines(f"{source}/coordinator/evidence/{a['fork']['operation']}/events.jsonl")
        cut = next(i for i, e in enumerate(events) if e["what"] == "recovery")
        for i, e in enumerate(events):
            detail = str(e.get("detail", "")) if e["what"] in ("read original", "read fork") else ""
            rows.append([n, "fork" if i < cut else "removal", e["ms"], e.get("took", ""), e["state"], e["type"], e["what"], e.get("member", ""), e.get("outcome", ""), detail])
        # The wall clock of the same process, to set the looks, which have no other time, beside the events.
        zero = at(events[0]["at"]) - events[0]["ms"]
        read = lambda f: json.load(open(f"{source}/attempts/attempt-{n:04d}/{f}.json"))
        meta, looks = read("meta"), {}
        own = {"fork": meta["forkChallengeToken"], "original": meta["originalChallengeToken"]}
        for f in ("before-fork", "fork-initial", "fork-after", "original-initial", "original-after"):
            o = read(f)
            assert o["errors"] == []
            p, servers = o["primary"], {"pg-1": o["primary"], **o["replicas"]}
            looks[f] = {
                "ms": round(at(o["capturedAt"]) - zero),
                "connections": sorted([x["applicationName"], x["pid"], x["clientPort"], x["backendStart"]] for x in p["replication"] + p["clientSessions"]),
                "replicasStreaming": [r["walReceiver"]["status"] == "streaming" for r in o["replicas"].values()],
                "wal": {"pg-1": p["currentLsn"], **{k: r["lastReplayLsn"] for k, r in o["replicas"].items()}},
                "rows": {k: s["workload"] for k, s in servers.items()},
                "table": {k: s["sacrificialTable"] for k, s in servers.items()},
                "marks": {k: {side: token in s["markers"] for side, token in own.items()} for k, s in servers.items()},
                "acknowledged": o["client"]["writer"]["lastAckSeq"],
                "clientProcesses": {k: o["client"][k]["alive"] for k in ("writer", "idle")},
            }
        i, m = read("isolation"), read("migration")
        forks.append({
            "fork": n, "startedAt": events[0]["at"], "removalMs": round(at(events[cut]["at"]) - events[cut]["ms"] - zero), "passed": a["success"], "checks": {c["name"]: c["ok"] for c in a["checks"]},
            "rearms": len(a["fork"]["rearms"]), "inventorySameAfterRemoval": a["inventorySame"], "looks": looks,
            "isolation": {"withinFork": [c["outcome"] for c in i["controls"]], "internet": i["internet"]["outcome"], "originals": [c["outcome"] for c in i["originals"]]},
            "migration": {k: m[k] for k in ("addedColumn", "rewrittenRows", "dropped")}, "wal": {"dropped": m["dropLsn"], "forkMark": meta["forkProgressLsn"], "originalMark": meta["originalProgressLsn"]},
            "newConnectionByName": read("fresh-connection")["ok"],
        })
    text = "[\n" + ",\n".join(json.dumps(f, separators=(",", ":")) for f in forks) + "\n]\n"
    assert not SECRET.search(text) and not any(SECRET.search(str(v)) for r in rows for v in r)
    with open(f"{HERE}/session-{name}-events.csv", "w") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow("fork part ms took state type what member outcome detail".split())
        w.writerows(rows)
    open(f"{HERE}/session-{name}-observations.json", "w").write(text)
