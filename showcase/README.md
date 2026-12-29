# Showcase

## Dashboard: the live forks, replayed

Open [`dashboard/index.html`](dashboard/index.html) in a browser. No server, no build, no network: four files in one folder.

It draws the [sanitized evidence](../docs/evidence) of the 23 live forks of 28 December 2026, and says on every view that it is **recorded, not live**.

| View | Key | |
|---|---|---|
| Fork | 1 | Originals and fork side by side, replayed at the recorded speed or slower |
| Connections | 2 | The four inherited TCP connections, and replication on both sides |
| Migration | 3 | The dropped table, the checksums, who the fork can reach, two histories |
| Results | 4 | All forks of the session, every check, and all three sessions |
| How it works | 5 | What Virtax does and what Parallax adds |

Space plays and stops, 0 goes back to the start, `f` hides the choice of fork, `t` changes between light and dark.
In the address: `?session=a&n=2#connections`, `?t=1000#fork`, `?theme=dark`, `?film`.

**What it does not show.** A state changes when the record has an answer for it, and nothing moves in between. PostgreSQL was read five times per fork: the originals before the fork and twice after its removal, the fork twice
in between. While the fork ran, only a mark was written to the original; the page shows no other reading of it from that time.

`data.js` is made from `docs/evidence` alone: `python3 showcase/dashboard/build.py`, and `--check` says whether it still is what the evidence gives.

## Live: the command on a real cluster

[`live/smoke.ts`](live/smoke.ts) has the `parallax` command fork a disposable PostgreSQL group, and judges it with the accepted checks. **[It passed live](../docs/command-live.md) on 29 December 2026.** The published live-session harness preserves the procedure and checks. Its cluster inventory has been replaced with synthetic identifiers, and its live entry point still requires the original accepted source trees. Its regression tests run the real command against a simulated cluster:

```bash
(cd cli && npm ci) && node --test showcase/live/smoke.test.ts      # about 40 seconds
```

[`live/take.mjs`](live/take.mjs) types the demonstration into a real shell and keeps every byte with its time; [`live/stub.sh`](live/stub.sh) lets it be tried without a cluster.

## Video

[`video/`](video) has the [storyboard](video/storyboard.md), the [timestamped narration](video/narration.md), [captions](video/captions.srt), and [how it was recorded](video/recording.md).
[`video/film/take.js`](video/film/take.js) is the live take itself, with addresses and machine IDs masked: open [`terminal.html`](video/film/terminal.html) to watch it.
