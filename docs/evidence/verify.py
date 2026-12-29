"""Works out the published results of sessions A (the second) and B again, from the files beside it. Python 3.9 or later, nothing else.

python3 docs/evidence/verify.py
"""
import csv, json, math, os

HERE = os.path.dirname(os.path.abspath(__file__))
ms = lambda e: float(e["ms"])
sent = lambda e: float(e["ms"]) - float(e["took"])
COLUMNS = ("paused", "capture", "active", "checked", "removal")
FIGURES = (("mean", lambda v: sum(v) / len(v)), ("median", lambda v: (v[(len(v) - 1) // 2] + v[len(v) // 2]) / 2),
           ("p95", lambda v: v[math.ceil(.95 * len(v)) - 1]), ("max", lambda v: v[-1]))


def read(session):
    """The events by fork, and what was seen of each fork."""
    events = list(csv.DictReader(open(os.path.join(HERE, f"session-{session}-events.csv"))))
    return {n: [e for e in events if int(e["fork"]) == n] for n in sorted({int(e["fork"]) for e in events})}, json.load(open(os.path.join(HERE, f"session-{session}-observations.json")))


def times(events):
    """What one fork took, in the order of COLUMNS."""
    fork, gone = ([e for e in events if e["part"] == part] for part in ("fork", "removal"))
    calls = lambda what: [e for e in fork if e["type"] == "call" and e["what"] == what]
    state = {e["state"]: ms(e) for e in fork if e["type"] == "state"}
    runs = {}
    for e in calls("read original"):
        if e["state"] == "resuming" and e["detail"] == "running":
            runs.setdefault(e["member"], ms(e))
    assert len(calls("pause")) == len(calls("make point")) == len(calls("point ready")) == len(runs) == 4
    # Every original was paused before the first capture, and every point was ready before the first resume.
    assert max(map(ms, calls("pause"))) < min(map(sent, calls("make point")))
    assert max(map(ms, calls("point ready"))) < min(map(sent, calls("resume")))
    return [max(runs.values()) - min(map(sent, calls("pause"))), max(map(ms, calls("point ready"))) - min(map(sent, calls("make point"))),
            state["checking"], state["complete"], ms(gone[-1]) - ms(gone[0])]


def figures(rows):
    return {name: [of(sorted(column)) for column in zip(*rows)] for name, of in FIGURES}


def streak(forks):
    """How many forks in a row, up to the last one, have every connection, row, table and probe as it has to be."""
    first, table, row = None, None, 0
    for f in forks:
        look = f["looks"]; before = look["before-fork"]
        first = first or before["connections"]; table = table or before["table"]["pg-1"]
        ok = f["passed"] and all(f["checks"].values()) and len(f["checks"]) == 14 and f["rearms"] == 0 and f["inventorySameAfterRemoval"]
        ok &= len(before["connections"]) == 4 and all(x["connections"] == first and all(x["replicasStreaming"]) for x in look.values())
        ok &= all(r["gaps"] == r["repeats"] == r["wrongValues"] == 0 and r["last"] == r["count"] for x in look.values() for r in x["rows"].values())
        ok &= all(x["rows"]["pg-1"]["count"] >= x["acknowledged"] for x in look.values())
        ok &= all((not t["exists"]) if name == "fork-after" else t == table for name, x in look.items() for t in x["table"].values())
        ok &= all(m == {"fork": True, "original": False} for m in look["fork-after"]["marks"].values()) and all(m == {"fork": False, "original": True} for m in look["original-after"]["marks"].values())
        ok &= f["isolation"] == {"withinFork": ["connected"] * 2, "internet": "blocked", "originals": ["blocked"] * 4}
        ok &= f["migration"] == {"addedColumn": True, "rewrittenRows": 50, "dropped": True} and f["newConnectionByName"]
        row = row + 1 if ok else 0
    return row


if __name__ == "__main__":
    good = True
    for session, wanted in (("a", 3), ("b", 20)):
        events, forks = read(session)
        print(f"Session {session.upper()}\nfork  paused  capture  active  checked  removal")
        rows = [times(e) for e in events.values()]
        line = lambda row, widths: "".join(f"{x:{w},.0f}" for x, w in zip(row, widths))
        for n, row in zip(events, rows):
            print(f"{n:4}" + line(row, (8, 9, 8, 9, 9)))
        print()
        for name, row in figures(rows).items():
            print(f"{name:6}" + line(row, (6, 9, 8, 9, 9)))
        print(f"\n{len(forks)} forks, the last {streak(forks)} in a row with every connection, row, table and probe as it has to be\n")
        good &= streak(forks) == len(forks) == wanted
    raise SystemExit(0 if good else 1)
