import { describe, expect, test } from "bun:test"
import { LeanLimitRules } from "./rules"

const used = (minutes: number, dollars: number) => ({ minutes, dollars })

describe("a limit is reached at its value", () => {
  for (const [name, level, reached] of [
    ["money under", { dollars: 2, used: used(0, 1.99) }, undefined],
    ["money at", { dollars: 2, used: used(0, 2) }, "agent: 2.00 USD"],
    ["money over", { dollars: 2, used: used(0, 2.01) }, "agent: 2.00 USD"],
    ["time under", { minutes: 20, used: used(19.99, 0) }, undefined],
    ["time at", { minutes: 20, used: used(20, 0) }, "agent: 20 minutes"],
    ["time over", { minutes: 20, used: used(21, 0) }, "agent: 20 minutes"],
    ["no money allowed and none spent", { dollars: 0, used: used(0, 0) }, undefined],
    ["no money allowed and a cent spent", { dollars: 0, used: used(0, 0.01) }, "agent: 0.00 USD"],
    ["no limit", { used: used(1000, 1000) }, undefined],
  ] as const)
    test(name, () => expect(LeanLimitRules.reached([{ scope: "agent", ...level }])?.limit).toBe(reached))

  test("the first level that is reached names the stop", () =>
    expect(
      LeanLimitRules.reached([
        { scope: "agent", dollars: 5, used: used(0, 1) },
        { scope: "session", dollars: 1, used: used(0, 3) },
      ]),
    ).toMatchObject({ limit: "session: 1.00 USD", used: "3.00 USD", grace: 60_000 }))
})

test("an agent file sets its own limits, but cannot raise the money limit", () => {
  const general = { minutes: 20, dollars: 2 }
  expect(LeanLimitRules.subagent(general, undefined)).toEqual(general)
  expect(LeanLimitRules.subagent(general, { minutes: 30, dollars: 0.5 })).toEqual({ minutes: 30, dollars: 0.5 })
  expect(LeanLimitRules.subagent(general, { dollars: 50 })).toEqual(general)
})
