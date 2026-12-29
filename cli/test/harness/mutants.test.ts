// The harness must catch a broken coordinator: each mutant of the model, by a named check.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Violation } from "../fake/check.ts";
import { coordinator, MUTANTS } from "../fake/model.ts";
import type { Mutant } from "../fake/model.ts";
import * as scenario from "../fake/scenarios.ts";
import { once, show } from "../fake/support.ts";
import type { Make } from "../fake/support.ts";

type Scenario = (make: Make) => Promise<Violation[]>;

const CAUGHT: Record<Mutant, [Scenario, check: string]> = {
  "resume-early": [scenario.clean, "inv6-resume-early"],
  "capture-early": [scenario.clean, "inv5-capture-early"],
  "no-resume-on-failure": [scenario.pointRefused, "inv1-original-running"],
  "release-to-fork": [scenario.clean, "inv7-release-fork"],
  "remove-by-name": [scenario.sameNames, "inv3-foreign-changed"],
  "journal-after": [scenario.clean, "inv10-journal"],
  "repeat-unknown-create": [scenario.captureUnanswered, "inv11-repeat"],
  "ignore-late-pause": [scenario.latePause, "inv1-original-running"],
  "ignore-late-create": [scenario.lateNetwork, "inv2-leftover"],
  "continue-expired": [scenario.expiredDuringCapture, "inv8-fork-without-armed"],
  "rearm-beyond": [scenario.opening(99), "rearm-budget"],
  "rearm-non-opening": [scenario.oneSided("FIN_WAIT1"), "rearm-reason"],
  "egress-on": [scenario.clean, "inv9-fork-net"],
  "ignore-stuck": [scenario.stuckSequence, "outcome"],
  "skip-mirror": [scenario.oneSided(), "inv4-pause-early"],
  "ignore-protect": [scenario.protectedMachines, "protected"],
  "take-live-owner": [scenario.liveOwner, "live-owner-touched"],
};

test("the model itself passes every scenario the mutants are shown", once, async () => {
  for (const run of new Set(Object.values(CAUGHT).map(([s]) => s))) assert.equal(show(await run((setup) => coordinator(setup))), "");
});

for (const mutant of MUTANTS) {
  const [run, expected] = CAUGHT[mutant];
  test(`mutant ${mutant} is caught by ${expected}`, once, async () => {
    const violations = await run((setup) => coordinator(setup, mutant));
    assert.ok(violations.some((v) => v.check === expected), `not caught; found instead:\n${show(violations)}`);
  });
}
