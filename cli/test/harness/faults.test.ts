// Every request of a fork, and of a removal, fails in every way there is.
import assert from "node:assert/strict";
import { test } from "node:test";
import { journals } from "../fake/check.ts";
import type { Violation } from "../fake/check.ts";
import { at, fault, places, where } from "../fake/faults.ts";
import type { FaultKind, Where } from "../fake/faults.ts";
import { load, NOT_RESUMED, report, Rig, SMALL, sweep } from "../fake/support.ts";

const make = await load();
const LISTS = new Set(["list", "machines", "networks"]);

interface Case { readonly at: Where; readonly kind: FaultKind; readonly ms: number; readonly label: string }

function cases(requests: readonly Where[]): Case[] {
  return requests.flatMap((place) => {
    // `late`: the request arrives so long after its caller gave up. Within `settle` the way back usually still sees it; after it, only a later recovery can.
    const kinds: [FaultKind, number, string?][] = [["refused", 0], ["lost-after", 0], ["lost-before", 0], ["never", 0], ["slow", 40],
      ["late", SMALL.settle / 3], ["late", SMALL.request + 2 * SMALL.settle, "after settle"], ["outage", 120]];
    if (LISTS.has(place.method)) kinds.push(["duplicate", 0], ["lag", SMALL.settle / 3]);
    return kinds.map(([kind, ms, note]) => ({ at: place, kind, ms, label: `${kind}${note ? ` ${note}` : ""} at ${where(place)}` }));
  });
}

/**
 * Whatever a single fault leaves is brought to rest as an operator would. Then every original runs, no gate is held and nothing is left, without exception.
 * A fault that leaves no doubt asks nobody to take note of anything; and `rest` itself refuses a doubt without a request that had no answer.
 */
async function judge(rig: Rig, c: Case): Promise<Violation[]> {
  const acknowledged = await rig.rest();
  if (["refused", "slow", "duplicate", "lag"].includes(c.kind)) {
    rig.want("attention-unwarranted", acknowledged.length === 0, `a fault that left no doubt had to be acknowledged: ${acknowledged.join("; ")}`);
  }
  return rig.check({ attention: false });
}

test("sweep: every request of a fork", async (t) => {
  const recorded = await Rig.group(make);
  const from = recorded.cluster.log.length;
  await recorded.fork("one", "complete");
  const all = cases(places(recorded.cluster.log.slice(from)));
  let unfired = 0;
  const { total, ran, failed } = await sweep("fork faults", all, (c) => c.label, async (c) => {
    const rig = await Rig.group(make);
    const injected = fault(c.kind, at(c.at.method, c.at.member, c.at.nth), c.ms);
    rig.cluster.faults = [injected];
    await rig.fork("one");
    if (!injected.fired) unfired++;
    return judge(rig, c);
  });
  t.diagnostic(`${ran} of ${total} cases over ${new Set(all.map((c) => where(c.at))).size} requests; ${unfired} polls did not come round again`);
  assert.equal(failed.length, 0, report(failed));
  assert.ok(unfired < ran / 10, "most faults must be met");
});

// The live sessions say that nobody else pauses the machines of their group, which they made for themselves. On that word a paused original is resumed for as
// long as the operation is open, whatever had an answer: so none is ever left paused for want of one, and what arrives late is undone by the next recovery.
test("sweep: every request about the originals, for a caller who says that nobody else pauses them", async (t) => {
  const word = { exclusive: true }, about = new Set(["pause", "resume", "capture", "machine"]);
  const recorded = await Rig.group(make);
  const from = recorded.cluster.log.length;
  await recorded.fork("one", "complete", word);
  const all = cases(places(recorded.cluster.log.slice(from)).filter((place) => about.has(place.method) && place.member !== "-"));
  const { total, ran, failed } = await sweep("exclusive faults", all, (c) => c.label, async (c) => {
    const rig = await Rig.group(make);
    rig.cluster.faults = [fault(c.kind, at(c.at.method, c.at.member, c.at.nth), c.ms)];
    const result = await rig.fork("one", undefined, word);
    const acknowledged = await rig.rest(word);
    const left = [...(result?.doubts ?? []), ...journals(rig.state).flatMap((j) => [...(j.doubts ?? []), ...(j.acknowledged?.doubts ?? [])])].filter((d) => NOT_RESUMED.test(d));
    rig.want("exclusive-left", left.length === 0, `an original was left paused although nobody else pauses it: ${left.join("; ")}`);
    if (["refused", "slow", "duplicate", "lag"].includes(c.kind)) rig.want("attention-unwarranted", acknowledged.length === 0, `a fault that left no doubt had to be acknowledged: ${acknowledged.join("; ")}`);
    return rig.check({ attention: false });
  });
  t.diagnostic(`${ran} of ${total} cases`);
  assert.equal(failed.length, 0, report(failed));
});

test("sweep: every request of a removal", async (t) => {
  const up = async () => {
    const rig = await Rig.group(make);
    await rig.fork("one", "complete");
    return rig;
  };
  const recorded = await up();
  const from = recorded.cluster.log.length;
  await recorded.bounded(recorded.coordinator().remove("one"), "remove");
  const all = cases(places(recorded.cluster.log.slice(from)));
  const { total, ran, failed } = await sweep("removal faults", all, (c) => c.label, async (c) => {
    const rig = await up();
    rig.cluster.faults = [fault(c.kind, at(c.at.method, c.at.member, c.at.nth), c.ms)];
    // A removal may reject or end in attention; what counts is that trying again ends it.
    await rig.coordinator().remove("one").catch(() => {});
    await rig.cluster.quiesce();
    if (journals(rig.state)[0]?.outcome !== "removed") await rig.bounded(rig.coordinator().recover(), "recover");
    if (journals(rig.state)[0]?.outcome !== "removed") await rig.bounded(rig.coordinator().remove("one"), "remove again");
    rig.want("outcome", journals(rig.state)[0]?.outcome === "removed", `${journals(rig.state)[0]?.outcome} after trying again`);
    return judge(rig, c);
  });
  t.diagnostic(`${ran} of ${total} cases`);
  assert.equal(failed.length, 0, report(failed));
});
