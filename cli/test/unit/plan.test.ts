import assert from "node:assert/strict";
import { test } from "node:test";
import { assign, isPrivate, ranges } from "../../src/plan.ts";

test("a range touches no known range and no used address", () => {
  const found = [...ranges("10.70.0.0/22", ["10.70.0.0/25"], ["10.70.2.9", "10.64.0.2"])];
  assert.deepEqual(found, ["10.70.1.0/24", "10.70.3.0/24"]);
  assert.deepEqual([...ranges("10.70.0.0/22", ["10.70.0.0/16"], [])], []);
});

test("members keep their last octet where it is free and usable", () => {
  const got = assign("10.70.4.0/24", [{ name: "a", ip: "10.64.0.2" }, { name: "b", ip: "10.64.1.2" }, { name: "c", ip: "10.64.0.255" }, { name: "d", ip: "10.64.0.4" }, { name: "e", ip: "10.64.9.0" }]);
  assert.deepEqual(got.map((m) => m.new), ["10.70.4.2", "10.70.4.3", "10.70.4.5", "10.70.4.4", "10.70.4.6"]);
  assert.equal(new Set(got.flatMap((m) => [m.old, m.new])).size, 10);
});

test("only private IPv4", () => {
  for (const ip of ["10.0.0.1", "172.16.0.1", "172.31.255.1", "192.168.1.1"]) assert.ok(isPrivate(ip), ip);
  for (const ip of ["11.0.0.1", "172.32.0.1", "192.169.0.1", "10.0.0.256", "10.0.1", "010.0.0.1", "::1", ""]) assert.ok(!isPrivate(ip), ip);
});
