import assert from "node:assert/strict";
import { test } from "node:test";
import type { GuestServiceStatus } from "../../../agent/interface.ts";
import { armBytes, compare } from "../../src/agent.ts";

const view = (flows: [number, string, number][], states: Record<string, number> = {}): GuestServiceStatus => ({
  version: 1, configured: true, configured_machine: "m", restore_hook_seen: false, generation: "g", worker: "running", ready: false, exit_code: null, signal: null, error: null,
  status: { version: 1, generation: "g", self: "x", phase: "armed", ready: false, gate: "closed", address: "10.0.0.2", sequence: 1, t: 0, error: null,
    flows: flows.map(([local_port, peer, peer_port]) => ({ local_port, peer, peer_port, inode: 1, state: "inherited", rx: 0, tx: 0 })),
    skipped: { not_established: states, outside: 0, other_local: 0 }, counters: { rx: 0, tx: 0, gated: 0, collisions: 0, errors: 0, fresh: 0, unplanned: 0, malformed: 0 } } });

test("both ends list every connection", () => {
  assert.deepEqual(compare({ a: view([[40, "b", 50], [41, "b", 50]]), b: view([[50, "a", 40], [50, "a", 41]]) }), { connections: { a: 2, b: 2 } });
});
test("one end alone is wrong, whichever it is", () => {
  assert.ok("wrong" in compare({ a: view([[40, "b", 50]]), b: view([]) }));
  assert.ok("wrong" in compare({ a: view([]), b: view([[50, "a", 40]]) }));
  assert.ok("wrong" in compare({ a: view([[40, "b", 50]], { FIN_WAIT1: 1 }), b: view([]) }), "a closing connection is no reason to arm again");
});
test("an opening connection is told apart, also when only one end lists it", () => {
  assert.deepEqual(compare({ a: view([[40, "b", 50]]), b: view([], { SYN_RECV: 1, TIME_WAIT: 3 }) }), { opening: { b: { SYN_RECV: 1 } } });
});
test("the same plan gives the same bytes", () => {
  const members = [{ name: "a", old: "10.0.0.2", new: "10.1.0.2" }];
  assert.deepEqual(armBytes("g", "a", members, 60), armBytes("g", "a", structuredClone(members), 60));
});
