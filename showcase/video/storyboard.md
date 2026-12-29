# Storyboard

**2:55**, nine scenes; the hard limit is 2:55. [Words with their times](narration.md) · [how it was recorded](recording.md)

**The story:** stateful infrastructure can be branched like code. PostgreSQL proves it, because it writes down who is connected and since when. It is the witness, not the product.

| Shot | Time | What is seen | Source | Label in the picture |
|---|---|---|---|---|
| 1-opening | 0:00-0:15 | Title; `git branch` beside a running system, whose live state is harder to reproduce | `film/scenes.html#opening` | |
| 2-group | 0:15-0:33 | The client, the primary, the two replicas, then their four connections | `film/scenes.html#group` | Diagram |
| 3-fork | 0:33-0:57 | The connections, then `parallax fork` | **Live take** | Genuine live session, real execution times. Rendered from its timed log |
| 4-connections | 0:57-1:15 | The same question to the fork, the same four rows marked | **Live take** | same |
| 5-migration | 1:15-1:39 | The table dropped in the fork, whole in the original, whose client goes on | **Live take** | same |
| 5c-isolation | 1:39-1:50 | The fork's client reaches its own primary and not the original | **Live take** | same |
| 6a-pause | 1:50-1:57 | The pause of all four, on the dashboard | Fork 20 of session B | Recorded evidence; slowed four times |
| 6b-diagram | 1:57-2:23 | Pause, capture, resume; what is Virtax's and what is ours; the translation | `film/scenes.html#diagram` | Diagram, not a recording |
| 7-chart | 2:23-2:41 | The pause of each of the 20 forks, the slow first one first, and both medians | `film/scenes.html#chart` | Recorded evidence, not live |
| 8a-removal | 2:41-2:49 | `parallax remove`, and the original goes on | **Live take** | Genuine live session, real execution times. Rendered from its timed log |
| 8b-end | 2:49-2:55 | Name, tagline, where the source and the evidence are | `film/scenes.html#end` | |

## What may not be said or shown

* No "zero downtime", "instant" or "production-ready". The originals pause.
* The filmed fork is the second of its group. Its 0.8 seconds are not what a first fork takes, and the picture says 4.7 beside it.
* 880 ms and 9.38 s are of session B, 28 December. `parallax fork` on camera ends when the fork is active; the 9.38 seconds include 4.6 of checks.
* A script types the commands, and the terminal is drawn from its record. Both are said.
* No "at one moment" or "instantly" for the capture: the group is paused, captured while paused, and resumed. No claim that nobody else can branch infrastructure.
* The connections that are kept are the group's internal IPv4 TCP connections, not every connection.
* Only PostgreSQL has been shown. "Any database" or "any service" has not.
