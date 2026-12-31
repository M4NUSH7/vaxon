import { describe, expect, test } from "bun:test"
import { ChecksReceipt } from "./receipt"

const entry = (level: "quick" | "full", state: ChecksReceipt.Entry["state"]) => ({
  command: `${level} ${state}`,
  level,
  state,
})

describe("the verdict", () => {
  for (const [name, checks, verdict] of [
    ["all configured checks passed", [entry("quick", "passed"), entry("full", "passed")], "PROVEN"],
    ["only full checks are configured and passed", [entry("full", "passed")], "PROVEN"],
    ["only quick checks are configured", [entry("quick", "passed")], "CHECKED"],
    ["one check did not run", [entry("quick", "passed"), entry("full", "not_run")], "CHECKED"],
    ["one check failed", [entry("quick", "passed"), entry("full", "failed")], "UNPROVEN"],
    ["one check timed out", [entry("full", "timeout")], "UNPROVEN"],
    ["nothing ran", [entry("full", "not_run")], "UNPROVEN"],
    ["nothing is configured", [], "UNPROVEN"],
  ] as const)
    test(`${name}: ${verdict}`, () => {
      expect(ChecksReceipt.of({ checks, weakened: [] }).verdict).toBe(verdict)
    })

  test("changed check commands and a stopped turn are never PROVEN, and the receipt says why", () => {
    const checks = [entry("full", "passed")]
    expect(ChecksReceipt.of({ checks, weakened: [], edited: true })).toMatchObject({
      verdict: "CHECKED",
      why: "the turn changed lean.checks, the commands of its start were used",
    })
    expect(ChecksReceipt.of({ checks, weakened: [], stopped: "the turn failed" })).toMatchObject({
      verdict: "UNPROVEN",
      why: "the turn failed",
    })
  })

  test("the checks that did not run are named", () => {
    expect(ChecksReceipt.of({ checks: [entry("quick", "passed"), entry("full", "not_run")], weakened: [] }).why).toBe(
      "not run: full not_run",
    )
  })
})
