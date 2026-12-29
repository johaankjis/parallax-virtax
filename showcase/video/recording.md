# How the video is made

## The live take

On 29 December 2026, commit `d4bf1e2`, in one approved session ([results](../../docs/command-live.md)). A single take supplied the terminal footage. The commands below describe the original session.

1. `node showcase/live/smoke.ts stage COMMIT 15` made the group and forked it once off camera, with 13 checks. That was the slow first fork.
2. `take.mjs STAGE_DIRECTORY OUT` typed the commands into a real `bash` under `script`, which keeps every byte that the shell shows with its time. It reads the free storage first, holds each answer against what is expected, and stops at the first that differs.
3. `touch STAGE_DIRECTORY/finish`: the accepted runner forked the group once more with all 14 checks, everything was removed, and the cluster was compared with before.

**What was done to the footage**
* `film/masked.py` covers IPv4 addresses and machine IDs with dots. Nothing else of the text is changed.
* `film/terminal.js` draws it at its real speed. No waiting for a command is cut. Between scenes, up to three seconds of stillness at the prompt are left out.
* Ours, not the terminal's: the colours, the headings, the marked rows, the line broken between words, and the map at the right. The map changes only when an answer has come, and takes its figures from it.
* `take.mjs`, `reach.ts` and the line for `reach` in `terminal.sh` were outside the repository during the session. They are here with other paths; the originals are kept with the evidence.

## The film

```bash
PLAYWRIGHT=DIR CHROMIUM=FILE FFMPEG=FILE node showcase/video/film/render.mjs OUT              # film.mp4, review.mp4, captions.srt
PLAYWRIGHT=DIR CHROMIUM=FILE FFMPEG=FILE node showcase/video/film/render.mjs OUT assemble     # only join, with OUT/voice.wav if it is there
```

`film.mp4` is clean and silent, `review.mp4` has the words below the picture. For the voice, read [the narration](narration.md) over `review.mp4`, save one file that begins at 0:00 as `OUT/voice.wav`, and `assemble`.

## Before it is published
- [ ] The voice is clear, says the figures on the screen, and the film is at most 2:55
- [ ] No VM address, key, e-mail address or other project in any frame: look through it once at half speed for this alone
- [ ] `captions.srt` goes with it, and the description says: "The commands are typed by a script. The terminal is drawn from its timed record; addresses and machine IDs are masked."
- [ ] Watched once by somebody who does not know the project: what does it do?
- [ ] Link in the README, opened logged out
