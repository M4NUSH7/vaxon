import { expect, test } from "bun:test"
import type { Fact, Trust } from "../../services"
import { LeanMemoryWeigh } from "./weigh"

const fact = (id: string, trust: Trust, validFrom = 1): Fact => ({
  id,
  category: "fact",
  text: `text of ${id}`,
  why: "",
  scope: "project",
  trust,
  session: "ses_1",
  events: ["e1"],
  quote: "q",
  files: [],
  tags: [],
  validFrom,
  decisionId: "d",
  createdAt: validFrom,
})
const read = (facts: readonly Fact[], weights: Record<string, number>, max = 5) => {
  const found = LeanMemoryWeigh.read(facts, new Map(Object.entries(weights)), max)
  return { facts: found.facts.map((item) => item.id), conflicting: found.conflicting }
}

test("facts that do not apply are left out, the best come first and never more than allowed", () => {
  const facts = [fact("a", "writer"), fact("b", "user"), fact("c", "check")]
  expect(read(facts, { a: 0.7, b: 0.49, c: 0.9 })).toEqual({ facts: ["c", "a"], conflicting: [] })
  expect(read(facts, { a: 0.7, b: 0.8, c: 0.9 }, 1).facts).toEqual(["c"])
})

test("of two contradicting words of the user the newer one wins, whatever the weights say", () => {
  const facts = [fact("old", "user", 1), fact("new", "user", 2)]
  expect(read(facts, { old: 0.99, new: 0.1, "old|new": 0.9 })).toEqual({ facts: ["new"], conflicting: [] })
})

test("the better source wins before the weights count", () => {
  const order: Trust[] = ["user", "check", "script", "writer"]
  for (const [index, trust] of order.slice(0, -1).entries()) {
    const facts = [fact("weak", order[index + 1]!, 1), fact("strong", trust, 2)]
    expect(read(facts, { weak: 0.99, strong: 0.2, "weak|strong": 0.9 })).toEqual({ facts: ["strong"], conflicting: [] })
  }
})

test("a later passed check does not overrule the user, both are shown", () => {
  const said = fact("said", "user", 1)
  const both = read([said, fact("shown", "check", 2)], { said: 0.9, shown: 0.6, "said|shown": 0.9 })
  expect(both.facts.toSorted()).toEqual(["said", "shown"])
  expect(both.conflicting).toEqual([["said", "shown"]])
  expect(read([said, fact("shown", "check", 0)], { said: 0.9, shown: 0.6, "said|shown": 0.9 }).facts).toEqual(["said"])
})

test("within one source the weight decides, and a close one leaves both marked", () => {
  const facts = [fact("a", "writer"), fact("b", "writer")]
  expect(read(facts, { a: 0.6, b: 0.76, "a|b": 0.5 })).toEqual({ facts: ["b"], conflicting: [] })
  expect(read(facts, { a: 0.6, b: 0.75, "a|b": 0.5 })).toEqual({ facts: ["b", "a"], conflicting: [["b", "a"]] })
  expect(read(facts, { a: 0.6, b: 0.75, "a|b": 0.5 }, 1)).toEqual({ facts: ["b"], conflicting: [["b", "a"]] })
  expect(read(facts, { a: 0.6, b: 0.75, "a|b": 0.4 })).toEqual({ facts: ["b", "a"], conflicting: [] })
})

test("how likely and how close count as given, and as before when nothing is given", () => {
  const facts = [fact("a", "writer"), fact("b", "writer")]
  const weights = new Map(Object.entries({ a: 0.6, b: 0.75, "a|b": 0.5 }))
  const ids = (yes?: number, close?: number) => {
    const found = LeanMemoryWeigh.read(facts, weights, 5, yes, close)
    return { facts: found.facts.map(({ id }) => id), conflicting: found.conflicting.length }
  }
  expect(ids()).toEqual({ facts: ["b", "a"], conflicting: 1 })
  expect(ids(0.5, 0.15)).toEqual(ids())
  expect(ids(0.5, 0.1)).toEqual({ facts: ["b"], conflicting: 0 })
  expect(ids(0.7)).toEqual({ facts: ["b"], conflicting: 0 })
  expect(ids(0.8)).toEqual({ facts: [], conflicting: 0 })
})

test("every fact is asked about once, and the pairs stay within bounds", () => {
  const facts = Array.from({ length: 12 }, (_, index) => fact(`f${index}`, "writer"))
  const { questions } = LeanMemoryWeigh.readAsk("request", facts, 5)
  expect(questions).toHaveLength(12 + 20)
  expect(new Set(questions.map((question) => question.value)).size).toBe(questions.length)
})

test("a proposal is new unless something else is more likely", () => {
  const { choose } = LeanMemoryWeigh.writeAsk(fact("p", "writer"), [fact("a", "writer")]).rule
  const chosen = (fresh: number, repeat: number, replace: number) =>
    choose(
      new Map([
        ["new", fresh],
        ["repeat:a", repeat],
        ["replace:a", replace],
      ]),
    )
  expect(chosen(0.1, 0.4, 0.3)).toBe("new")
  expect(chosen(0.8, 0.8, 0.3)).toBe("new")
  expect(chosen(0.3, 0.8, 0.6)).toBe("repeat:a")
  expect(chosen(0.3, 0.6, 0.8)).toBe("replace:a")
})
