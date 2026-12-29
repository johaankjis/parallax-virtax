"""Makes data.js for the dashboard from docs/evidence, and from nothing else. `--check` only says whether data.js is what it would make.

python3 showcase/dashboard/build.py [--check]
"""
import json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "../../docs/evidence"))
sys.dont_write_bytecode = True
import verify  # noqa: E402

MEMBERS = ("client", "pg-1", "pg-2", "pg-3")


def moments(events):
    """When what is drawn was recorded: milliseconds from the start of the operation."""
    fork = [e for e in events if e["part"] == "fork"]
    call = lambda what, m, **more: [e for e in fork if e["type"] == "call" and e["what"] == what and e["member"] == m and all(e[k] == v for k, v in more.items())]
    states = [[e["state"], verify.ms(e)] for e in fork if e["type"] == "state"]
    removal = [e for e in events if e["part"] == "removal"]
    members = {}
    for m in MEMBERS:
        members[m] = {
            "gateClosed": verify.ms(call("arm", m)[0]), "pauseAsked": round(verify.sent(call("pause", m)[0]), 1), "paused": verify.ms(call("pause", m)[0]), "pointAsked": round(verify.sent(call("make point", m)[0]), 1),
            "pointReady": verify.ms(call("point ready", m)[0]), "running": verify.ms(call("read original", m, state="resuming", detail="running")[0]), "gateOpen": verify.ms(call("release", m)[0]),
            "forkMade": verify.ms(call("make machine", m)[0]), "forkRunning": verify.ms(call("read fork", m, detail="running")[0]),
        }
    return {"states": states, "members": members, "requests": sum(e["type"] == "call" for e in events), "removal": [round(verify.ms(removal[0]), 1), round(verify.ms(removal[-1]), 1)]}


sessions = {}
for name in "ab":
    events, forks = verify.read(name)
    rows = [verify.times(e) for e in events.values()]
    sessions[name] = {
        "streak": verify.streak(forks), "columns": verify.COLUMNS, "figures": {k: [round(x, 1) for x in v] for k, v in verify.figures(rows).items()},
        "forks": [{**f, "times": [round(x, 1) for x in row], **moments(e)} for f, row, e in zip(forks, rows, events.values())],
    }
# Not worked out here: the session that ended before any fork, as docs/milestone-2.md has it.
first = {"startedAt": "2026-12-27T23:47:44Z", "commit": "5721cb6", "passed": False, "attempts": 0, "why": "The test runner gave the machines a command that ended at once. No fork was begun."}
text = "// Made by build.py from docs/evidence. Do not change by hand.\nwindow.EVIDENCE = " + json.dumps({"commit": "6539dd6", "firstSession": first, "sessions": sessions}, separators=(",", ":")) + ";\n"
path = os.path.join(HERE, "data.js")
if "--check" in sys.argv:
    same = os.path.exists(path) and open(path).read() == text
    print("data.js is what docs/evidence makes" if same else "data.js is NOT what docs/evidence makes")
    raise SystemExit(0 if same else 1)
open(path, "w").write(text)
print(f"data.js: {len(text):,} characters")
