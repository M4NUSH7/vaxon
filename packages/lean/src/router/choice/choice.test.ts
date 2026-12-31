import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { LeanFeatures } from "../../features"
import type { Lean } from "../../lean"
import { LeanRuntime } from "../../runtime"
import type { Candidate, ChoiceInput, Task } from "../../services"
import { LeanChoice } from "./index"

const model = (name: string, more: Partial<Candidate> = {}): Candidate => ({
  name,
  score: 0.8,
  costUsd: 0.125,
  listUsd: 0.125,
  contextTokens: 100_000,
  readsImages: false,
  connected: true,
  ...more,
})

const strong = model("a/strong#high", { score: 0.9, costUsd: 0.5, listUsd: 0.5 })
const cheap = model("b/cheap#low", { score: 0.6, costUsd: 0.0625, listUsd: 0.0625 })
const middle = model("c/middle")

const task = (more: Partial<Task> = {}): Task => ({
  kind: "fix",
  risk: "normal",
  files: [],
  hasCheck: true,
  contextTokens: 50_000,
  hasImages: false,
  ...more,
})

const input = (more: Partial<ChoiceInput> = {}): ChoiceInput => ({
  task: task(),
  candidates: [strong, cheap, middle],
  strong: strong.name,
  deny: [],
  minChance: { with_check: 0.5, without_check: 0.875 },
  shortlist: 8,
  budget: { perTask: 1, leftInProject: 50 },
  ...more,
})

const offered = (given: ChoiceInput) => LeanChoice.shortlist(given).options.map((option) => option.name)
const why = (given: ChoiceInput, name: string) =>
  LeanChoice.shortlist(given).excluded.find((option) => option.value === name)?.excluded
const chances = (values: Record<string, number>) => new Map(Object.entries(values))
const picked = (given: ChoiceInput, values: Record<string, number>) => LeanChoice.pick(given, chances(values)).model

// One model with one field at the value under test, next to two that always fit.
const tried = (more: Partial<Candidate>, given: Partial<ChoiceInput> = {}) => {
  const subject = model("d/subject", more)
  const all = input({ candidates: [strong, cheap, middle, subject], ...given })
  return { kept: offered(all).includes(subject.name), why: why(all, subject.name) }
}

describe("filter", () => {
  test.each([
    ["under", 49_999, false],
    ["at", 50_000, true],
    ["over", 50_001, true],
  ])("context %s the size of the task", (_, contextTokens, kept) => {
    expect(tried({ contextTokens }).kept).toBe(kept)
  })

  test("an unknown context size removes nothing", () => {
    expect(tried({ contextTokens: undefined }).kept).toBe(true)
  })

  test.each([
    ["under", 0.25, true],
    ["at", 0.5, true],
    ["over", 0.625, false],
  ])("one try %s the limit per task", (_, costUsd, kept) => {
    expect(tried({ costUsd }, { budget: { perTask: 0.5, leftInProject: 50 } }).kept).toBe(kept)
  })

  test.each([
    ["under", 0.5, true],
    ["at", 0.625, true],
    ["over", 0.75, false],
  ])("one try %s the money left for the project", (_, costUsd, kept) => {
    expect(tried({ costUsd }, { budget: { perTask: 1, leftInProject: 0.625 } }).kept).toBe(kept)
  })

  test.each([
    ["under", 0.99, true],
    ["at", 1, false],
    ["over", 1.2, false],
  ])("an allowance %s full", (_, allowanceUsed, kept) => {
    expect(tried({ allowanceUsed, costUsd: 0 }).kept).toBe(kept)
  })

  test("a subscription try costs no money, whatever its normal price", () => {
    const budget = { perTask: 0.5, leftInProject: 50 }
    expect(tried({ allowanceUsed: 0.5, costUsd: 0, listUsd: 4 }, { budget }).kept).toBe(true)
  })

  test("every removed model carries its reason", () => {
    const given = input({
      task: task({ hasImages: true }),
      deny: ["e", "f/model", "g/model#high"],
      candidates: [
        model("a/strong#high", { readsImages: true }),
        model("b/off", { connected: false, readsImages: true }),
        model("c/blind"),
        model("d/unpriced", { costUsd: undefined, readsImages: true }),
        model("e/provider", { readsImages: true }),
        model("f/model#low", { readsImages: true }),
        model("g/model#high", { readsImages: true }),
        model("g/model#low", { readsImages: true }),
        model("h/unscored", { score: undefined, readsImages: true }),
        model("i/subscription", { allowanceUsed: 0.5, listUsd: undefined, readsImages: true }),
      ],
    })
    const list = LeanChoice.shortlist(given)
    expect(list.options.map((option) => option.name)).toEqual(["a/strong#high", "g/model#low"])
    expect(Object.fromEntries(list.excluded.map((option) => [option.value, option.excluded]))).toEqual({
      "b/off": "its provider is not connected",
      "c/blind": "it cannot read images",
      "d/unpriced": "it has no known price",
      "e/provider": "it is on the deny list",
      "f/model#low": "it is on the deny list",
      "g/model#high": "it is on the deny list",
      "h/unscored": "it has no score",
      "i/subscription": "it has no known price",
    })
  })

  test("with a list only its models are offered, scored or not", () => {
    const given = input({
      allowed: ["b/cheap", "d/unscored#low"],
      candidates: [strong, cheap, middle, model("d/unscored#low", { score: undefined })],
    })
    expect(offered(given).toSorted()).toEqual(["b/cheap#low", "d/unscored#low"])
    expect(why(given, "c/middle")).toBe("it is not on the allowed list")
  })
})

describe("shortlist", () => {
  test.each([
    [2, 3],
    [3, 3],
    [4, 3],
  ])("keeps at most %d of 3, with a reason for the rest", (size, total) => {
    const list = LeanChoice.shortlist(input({ shortlist: size }))
    expect(list.options.length).toBe(Math.min(size, total))
    expect(list.options.length + list.excluded.length).toBe(total)
  })

  test("the same input gives the same list in any order", () => {
    for (const more of [{}, { deny: ["b", "c"] }])
      expect(LeanChoice.shortlist(input({ ...more, candidates: [middle, strong, cheap] }))).toEqual(
        LeanChoice.shortlist(input(more)),
      )
  })

  test.each([0, -1])("a budget of %d left stops and asks", (leftInProject) => {
    const list = LeanChoice.shortlist(input({ budget: { perTask: 1, leftInProject } }))
    expect(list.stop).toBe("the budget of the project is spent")
    expect(list.decided).toBeUndefined()
    expect(list.options).toEqual([])
    expect(list.excluded.length).toBe(3)
  })

  test("work with a high risk goes to the strong model without a question", () => {
    const list = LeanChoice.shortlist(input({ task: task({ risk: "high" }) }))
    expect(list.decided?.model).toBe(strong.name)
    expect(list.excluded.map((option) => option.value)).toEqual([cheap.name, middle.name])
  })

  test("work with a high risk never goes to a weaker model", () => {
    const list = LeanChoice.shortlist(
      input({ task: task({ risk: "high" }), budget: { perTask: 0.25, leftInProject: 50 } }),
    )
    expect(list.decided).toBeUndefined()
    expect(list.stop).toContain("above the limit")
  })

  test("one model left needs no question only when it is the strong model", () => {
    expect(LeanChoice.shortlist(input({ allowed: [strong.name] })).decided?.model).toBe(strong.name)
    expect(LeanChoice.shortlist(input({ allowed: [cheap.name] })).decided).toBeUndefined()
  })

  test("no model left goes to the strong one", () => {
    expect(LeanChoice.shortlist(input({ allowed: ["z/gone"] })).decided?.model).toBe(strong.name)
  })

  test("nothing fits the budget, the strong model included: stop", () => {
    const list = LeanChoice.shortlist(input({ budget: { perTask: 0.03125, leftInProject: 50 } }))
    expect(list.decided).toBeUndefined()
    expect(list.stop).toContain("above the limit")
    expect(list.excluded.length).toBe(3)
  })

  test("a denied strong model stops, also when it is not among the candidates", () => {
    for (const candidates of [
      [strong, cheap, middle],
      [cheap, middle],
    ])
      for (const more of [{ task: task({ risk: "high" }) }, { allowed: ["z/gone"] }]) {
        const list = LeanChoice.shortlist(input({ candidates, deny: ["a"], ...more }))
        expect(list.decided).toBeUndefined()
        expect(list.stop).toContain("it is on the deny list")
      }
  })

  test("a strong model that is not among the candidates stops, also when another model fits", () => {
    for (const more of [{}, { task: task({ risk: "high" }) }, { allowed: ["z/gone"] }]) {
      const given = input({ candidates: [cheap, middle], ...more })
      const list = LeanChoice.shortlist(given)
      expect(list.stop).toContain("a/strong#high is not among the candidates")
      expect(list.decided).toBeUndefined()
      expect(list.options).toEqual([])
      expect(list.excluded.map((option) => option.value)).toEqual([cheap.name, middle.name])
      expect(LeanChoice.pick(given, chances({ [cheap.name]: 1 })).stop).toBe(list.stop!)
    }
  })

  test("a list cut to one model does not claim that the others were ruled out", () => {
    const list = LeanChoice.shortlist(input({ shortlist: 1 }))
    expect(list.decided).toBeUndefined()
    expect(why(input({ shortlist: 1 }), cheap.name)).toBe("it is not among the 1 best by score and price")
    expect(LeanChoice.shortlist(input({ allowed: [strong.name] })).decided).toEqual({
      model: strong.name,
      why: "it is the only model left",
    })
  })

  test("a strong model without a known price still takes work with a high risk", () => {
    const unpriced = model(strong.name, { costUsd: undefined })
    const list = LeanChoice.shortlist(input({ candidates: [unpriced, cheap], task: task({ risk: "high" }) }))
    expect(list.decided?.model).toBe(strong.name)
  })
})

describe("pick", () => {
  test.each([
    ["under", 0.4375, strong.name],
    ["at", 0.5, cheap.name],
    ["over", 0.5625, cheap.name],
  ])("a chance %s the lowest with a check", (_, chance, expected) => {
    expect(picked(input(), { [cheap.name]: chance })).toBe(expected)
  })

  test.each([
    ["under", 0.8125, strong.name],
    ["at", 0.875, cheap.name],
    ["over", 0.9375, cheap.name],
  ])("a chance %s the lowest without a check", (_, chance, expected) => {
    expect(picked(input({ task: task({ hasCheck: false }) }), { [cheap.name]: chance })).toBe(expected)
  })

  test("the price of a failed try counts", () => {
    // 0.0625 + 0.4 * 0.5 = 0.2625 against 0.125 + 0.05 * 0.5 = 0.15
    expect(picked(input(), { [cheap.name]: 0.6, [middle.name]: 0.95 })).toBe(middle.name)
    // 0.0625 + 0.05 * 0.5 = 0.0875
    expect(picked(input(), { [cheap.name]: 0.95, [middle.name]: 0.95 })).toBe(cheap.name)
  })

  test.each([
    ["under", 0.375, cheap.name],
    ["at", 0.3125, cheap.name],
    ["over", 0.25, strong.name],
  ])("an expected cost %s the limit per task", (_, perTask, expected) => {
    // 0.0625 + 0.5 * 0.5 = 0.3125
    expect(picked(input({ budget: { perTask, leftInProject: 50 } }), { [cheap.name]: 0.5 })).toBe(expected)
  })

  test.each([
    ["above the limit", { budget: { perTask: 0.25, leftInProject: 50 } }],
    ["left for the project", { budget: { perTask: 1, leftInProject: 0.25 } }],
    ["it is on the deny list", { deny: ["a"] }],
    ["its provider is not connected", { candidates: [{ ...strong, connected: false }, cheap, middle] }],
  ])("stops when no model is good enough and for the strong one: %s", (reason, more) => {
    const given = input(more)
    expect(LeanChoice.shortlist(given).stop).toBeUndefined()
    const choice = LeanChoice.pick(given, chances({ [cheap.name]: 0.1, [middle.name]: 0.1 }))
    expect(choice.model).toBe(strong.name)
    expect(choice.stop).toContain(reason)
    expect(LeanChoice.pick(given, chances({ [cheap.name]: 1 }))).toMatchObject({ model: cheap.name })
    expect(LeanChoice.pick(given, chances({ [cheap.name]: 1 })).stop).toBeUndefined()
  })

  test("does not stop when the strong model can take the task", () => {
    const choice = LeanChoice.pick(input(), new Map())
    expect(choice.model).toBe(strong.name)
    expect(choice.stop).toBeUndefined()
  })

  test("a subscription is cheaper the emptier its allowance is", () => {
    const plan = (allowanceUsed: number) => model("d/plan", { costUsd: 0, listUsd: 0.25, allowanceUsed, score: 0.8 })
    const values = { [middle.name]: 0.9, "d/plan": 0.9 }
    const given = (used: number) => input({ candidates: [strong, middle, plan(used)] })
    expect(picked(given(0.25), values)).toBe("d/plan")
    expect(picked(given(0.75), values)).toBe(middle.name)
  })

  test("in a running session another model has to earn the rewrite of the cache", () => {
    const values = { [cheap.name]: 0.9, [middle.name]: 0.9 }
    const running = (switchUsd: number) => input({ running: { model: middle.name, switchUsd } })
    expect(picked(running(0.03125), values)).toBe(cheap.name)
    expect(picked(running(0.125), values)).toBe(middle.name)
  })

  test.each([
    ["under", 0.1875, true],
    ["at", 0.25, true],
    ["over", 0.3125, false],
  ])("one try with the rewrite of the cache %s the limit per task", (_, switchUsd, kept) => {
    const running = { model: middle.name, switchUsd }
    const given = input({ running, budget: { perTask: 0.75, leftInProject: 50 } })
    expect(offered(given).includes(strong.name)).toBe(kept)
    expect(offered(given)).toContain(middle.name)
  })

  test("a lone cheap model is still asked about its chance", () => {
    const given = input({
      candidates: [model(strong.name, { score: undefined }), model(cheap.name, { score: 0.05 })],
      task: task({ hasCheck: false }),
    })
    expect(LeanChoice.shortlist(given).decided).toBeUndefined()
    expect(picked(given, { [cheap.name]: 0.05 })).toBe(strong.name)
    expect(picked(given, { [cheap.name]: 0.9 })).toBe(cheap.name)
  })

  test("no answer changes a choice that needs no question", () => {
    const values = chances({ [cheap.name]: 1 })
    expect(LeanChoice.pick(input({ task: task({ risk: "high" }) }), values).model).toBe(strong.name)
    expect(LeanChoice.pick(input({ budget: { perTask: 1, leftInProject: 0 } }), values)).toEqual({
      model: strong.name,
      why: "the budget of the project is spent",
      stop: "the budget of the project is spent",
    })
  })

  test("a model without a usable chance is not picked", () => {
    for (const chance of [Number.NaN, 1.5, -1]) expect(picked(input(), { [cheap.name]: chance })).toBe(strong.name)
    expect(picked(input(), {})).toBe(strong.name)
  })

  test("the same input gives the same choice", () => {
    const values = { [cheap.name]: 0.9, [middle.name]: 0.9 }
    expect(LeanChoice.pick(input({ candidates: [middle, strong, cheap] }), chances(values))).toEqual(
      LeanChoice.pick(input(), chances(values)),
    )
  })
})

describe("switch", () => {
  const entry = LeanFeatures.ALL.find((feature) => feature.folder === "router/choice")!

  const decidedWith = (router: unknown) =>
    Effect.gen(function* () {
      const seen: Lean.Lean[] = []
      const runtime = yield* LeanRuntime.make({
        folders: { project: "/project", lean: "/project/.lean", data: "/data" },
        sources: Effect.succeed([{ scope: "user", value: { router, keys: { enabled: true } } }]),
        write: () => Effect.void,
        features: [
          { ...entry, stage: "first" },
          {
            folder: "probe",
            switch: "keys",
            stage: "first",
            register: (lean) => Effect.sync(() => void seen.push(lean)),
          },
        ],
      })
      yield* runtime.run("first", {} as never, {} as never)
      return seen[0].services.choice.shortlist(input({ task: task({ risk: "high" }) })).decided?.why
    }).pipe(Effect.scoped, Effect.runPromise)

  test("off: no choice rule is registered", async () => {
    expect(await decidedWith({ mode: "off" })).toBe("no choice rule")
  })

  test("on: the rule is there", async () => {
    expect(await decidedWith({ mode: "log" })).toBe("work with a high risk goes to the strong model")
  })
})
