# Narration, with times

The film is **2:55** and silent until a voice is recorded. Each line begins at the time before it and ends before the next one, at an unhurried pace. `film/render.mjs` makes the captions of exactly these lines, and refuses a line that is too long for its place.
Every figure is on the screen while it is said. Do not say "zero downtime", "instant" or "production-ready": the originals pause.

## 1 · 0:00 · Opening (drawn)

`0:00.6` This is Parallax.
`0:02.9` Branching source code is easy.
`0:05.8` Reproducing a live distributed system is much harder:
`0:09.6` its machines, their memory, and the TCP connections already open between them.

## 2 · 0:15 · The system (diagram)

`0:15.4` Take this one: four Virtax microVMs, running PostgreSQL.
`0:20.0` A primary, two replicas, and a client that keeps writing.
`0:25.0` Four TCP connections are already open between them.
`0:29.3` Parallax forks the whole group, together.

## 3 · 0:33 · One command (live)

`0:33.3` This is a genuine live session, rendered from its timed log.
`0:38.3` PostgreSQL lists its open connections.
`0:41.5` One command forks the group.
`0:44.2` This wait is the real one.
`0:47.9` Up in 4.7 seconds. Originals paused for 0.8.
`0:53.1` The first fork paused them for 4.7.

## 4 · 0:57 · The same connections (live)

`0:57.4` Now the same question, to the fork.
`1:00.6` The same processes, the same ports, the same start times.
`1:05.3` Nobody reconnected. These TCP connections were open before the fork,
`1:10.3` and both copies keep using them, on separate networks.

## 5 · 1:15 · A destroyed table (live)

`1:15.4` Now something destructive: we drop a table in the fork.
`1:21.2` In the fork, it is gone.
`1:25.6` In the original, all fifty rows are still there,
`1:30.6` and its client is still writing.
`1:34.4` Two histories, from one starting point.

## 6 · 1:39 · Two networks (live)

`1:39.4` The fork has a network of its own.
`1:42.8` Its client reaches its own primary,
`1:46.4` but gets no answer from the original.

## 7 · 1:50 · How it works (slowed replay, then diagram)

`1:50.3` Slowed down: Parallax pauses the entire group,
`1:54.4` captures the machines while they are paused, and resumes the originals.
`2:00.0` Virtax supplies the machine primitives: pause, capture, restore, and guest service lifecycle.
`2:06.3` Our TypeScript coordinator orchestrates the connected group.
`2:10.2` In the fork, our Rust agent and eBPF classifiers translate
`2:14.9` inherited internal IPv4 TCP connections to the new addresses.
`2:20.2` PostgreSQL itself is not modified.

## 8 · 2:23 · The benchmark (recorded on 28 December)

`2:23.4` Separately, we forked it live twenty times in a row.
`2:27.6` All twenty passed, with fourteen mandatory checks each.
`2:31.1` Median pause: 880 milliseconds.
`2:33.8` Median verified fork: 9.38 seconds.
`2:37.5` The first was slower. All ran under nested virtualization.

## 9 · 2:41 · The end (live, then the card)

`2:41.4` One command removes the fork. The original carries on.
`2:49.4` Parallax. Fork your infrastructure, not just your code.
