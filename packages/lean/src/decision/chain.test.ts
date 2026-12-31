import { describe, expect, test } from "bun:test"
import type { StorageDomain } from "@vaxon/plugin/effect/storage"
import type { StorageScanOptions } from "@vaxon/plugin/storage"
import type { DecisionAnswer } from "@vaxon/schema/generate"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import type { Entry, Kind } from "../lines.js"
import { INERT, type Ask } from "../services.js"
import { DEFAULTS, type Settings } from "../settings.js"
import { ANSWER, LINE, LeanChain } from "./chain.js"

type Decisions = Effect.Effect<readonly DecisionAnswer[], Error>
type Text = Effect.Effect<string, Error>
type Bill = { readonly cost?: number; readonly tokens?: { readonly input?: number; readonly output?: number } }

const chances = (values: Readonly<Record<string, number>>): Decisions =>
  Effect.succeed(Object.entries(values).map(([name, probability]) => ({ name, type: "predicate", probability })))

const good = chances({ "p/cheap": 0.9, "p/strong#high": 0.4 })
const goodText = Effect.succeed('```json\n{"weights":{"p/cheap":0.2,"p/strong#high":0.8}}\n```')
const down = Effect.fail(new Error("the host is down"))

function setup(options: {
  readonly models?: Readonly<Record<string, Decisions>>
  readonly strong?: Text
  readonly chain?: string[]
  readonly replay?: boolean
  readonly deny?: string[]
  /** What each model says its answer used. */
  readonly bills?: Readonly<Record<string, Bill>>
  /** Stands in for the storage scan of the cleanup. */
  readonly scan?: StorageDomain["scan"]
}) {
  const asked: { model: string; sent: string }[] = []
  const lines: Entry[] = []
  const kept = new Map<string, unknown>()
  const scans: StorageScanOptions[] = []
  const state = { replay: options.replay ?? false, deny: options.deny ?? [] }
  const settings = (): Settings => ({
    ...DEFAULTS,
    log: { ...DEFAULTS.log, enabled: true },
    router: {
      ...DEFAULTS.router,
      mode: "auto",
      deny: state.deny,
      ...(options.strong ? { strong: "s/strong#low" } : {}),
    },
    decision: { ...DEFAULTS.decision, chain: options.chain ?? ["a/first", "b/second"], replay: state.replay },
  })
  const decisions = LeanChain.make({
    settings,
    log: () => ({
      ...INERT.log,
      write: <K extends Kind>(entry: Entry<K>) =>
        Effect.sync(() => {
          lines.push(entry as Entry)
          return entry.id ?? ""
        }),
    }),
    storage: {
      get: (key) => Effect.sync(() => kept.get(key) as never),
      set: (key, value) => Effect.sync(() => void kept.set(key, value)),
      remove: (key) => Effect.sync(() => void kept.delete(key)),
      scan:
        options.scan ??
        ((scanOptions) =>
          Effect.sync(() => {
            scans.push(scanOptions)
            return { entries: [] }
          })),
    },
    generate: {
      decisions: (input) =>
        Effect.suspend(() => {
          const model = `${input.model.providerID}/${input.model.id}`
          asked.push({ model, sent: JSON.stringify(input) })
          return (options.models?.[model] ?? down).pipe(
            Effect.map((answers) => ({ answers: [...answers], ...(options.bills?.[model] as object) })),
          )
        }),
      text: (input) =>
        Effect.suspend(() => {
          asked.push({ model: `${input.model?.providerID}/${input.model?.id}`, sent: input.prompt })
          return (options.strong ?? down).pipe(Effect.map((text) => ({ text, ...options.bills?.["s/strong"] })))
        }),
    },
  })
  const decision = () => lines.filter((line) => line.kind === "decision").at(-1)!
  return { decisions, asked, lines, kept, scans, state, decision }
}

const question: Ask = {
  point: "route",
  session: "ses_1",
  agent: "build",
  question: "Which model will pass the checks?",
  questionSet: "route-1",
  input: { task: "fix the test", files: ["a.ts"] },
  questions: [
    { value: "p/cheap", text: "p/cheap will pass the checks.", costUsd: 0.01 },
    { value: "p/strong#high", text: "p/strong#high will pass the checks." },
  ],
  excluded: [{ value: "p/dear", weight: 0, excluded: "over the budget" }],
  rule: { name: "highest", choose: (weights) => [...weights].toSorted((a, b) => b[1] - a[1])[0]![0] },
}

const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())))

/** Asks and lets the clock run, so that a model that never answers reaches its time limit. */
const after = (seconds: number, decisions: ReturnType<typeof setup>["decisions"]) =>
  run(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(decisions.ask(question))
      yield* TestClock.adjust(`${seconds} seconds`)
      return yield* Fiber.join(fiber)
    }),
  )

describe("the decision chain", () => {
  test("the first model answers, the rule chooses and the line says all of it", async () => {
    const chain = setup({ models: { "a/first": good } })
    const decided = await run(chain.decisions.ask(question))
    expect(decided).toMatchObject({ chosen: "p/cheap", answeredBy: "a/first", source: "decision" })
    expect([...decided!.weights]).toEqual([
      ["p/cheap", 0.9],
      ["p/strong#high", 0.4],
    ])
    expect(chain.asked.map((call) => call.model)).toEqual(["a/first"])
    expect(chain.lines).toHaveLength(1)
    expect(chain.decision()).toMatchObject({
      id: decided!.id,
      session: "ses_1",
      agent: "build",
      status: "ok",
      point: "route",
      questionSet: "route-1",
      inputHash: decided!.inputHash,
      rule: "highest",
      chosen: "p/cheap",
      outcome: { verdict: "open" },
      attempts: [{ model: "a/first", ms: 0, result: "ok" }],
      options: [
        { value: "p/cheap", weight: 0.9, costUsd: 0.01 },
        { value: "p/strong#high", weight: 0.4 },
        { value: "p/dear", weight: 0, excluded: "over the budget" },
      ],
    })
  })

  test("a failing first model leaves the question to the second", async () => {
    const chain = setup({ models: { "b/second": good } })
    const decided = await run(chain.decisions.ask(question))
    expect(decided).toMatchObject({ answeredBy: "b/second", source: "decision" })
    expect(decided!.attempts.map((attempt) => [attempt.model, attempt.result])).toEqual([
      ["a/first", "error"],
      ["b/second", "ok"],
    ])
  })

  test("two seconds each for the decision models, then the strong model answers as text", async () => {
    const chain = setup({ models: { "a/first": Effect.never, "b/second": Effect.never }, strong: goodText })
    const decided = await after(4, chain.decisions)
    expect(decided).toMatchObject({ chosen: "p/strong#high", answeredBy: "s/strong#low", source: "strong" })
    expect(decided!.attempts).toEqual([
      { model: "a/first", ms: 2000, result: "timeout" },
      { model: "b/second", ms: 2000, result: "timeout" },
      { model: "s/strong#low", ms: 0, result: "ok" },
    ])
    expect(chain.lines.find((line) => line.kind === "model")).toMatchObject({
      purpose: "decision_fallback",
      model: "s/strong",
      effort: "low",
      session: "ses_1",
      status: "ok",
    })
  })

  const unusable: Readonly<Record<string, Decisions>> = {
    "an unlisted option": chances({ "p/cheap": 0.9, "p/other": 0.4 }),
    "one option too many": chances({ "p/cheap": 0.9, "p/strong#high": 0.4, "p/other": 1 }),
    "a missing option": chances({ "p/cheap": 0.9 }),
    "a chance above 1": chances({ "p/cheap": 9, "p/strong#high": 0.4 }),
    "a refused question": Effect.succeed([
      { name: "p/cheap", type: "predicate", probability: 1 },
      { name: "p/strong#high", type: "error", reason: "refusal" },
    ]),
  }
  for (const [name, answer] of Object.entries(unusable))
    test(`an answer with ${name} is invalid and the next model is asked`, async () => {
      const chain = setup({ models: { "a/first": answer, "b/second": good } })
      const decided = await run(chain.decisions.ask(question))
      expect(decided!.answeredBy).toBe("b/second")
      expect(decided!.attempts[0]!.result).toBe("invalid")
    })

  test("when nobody gives a usable answer there is no decision and the line says why", async () => {
    const unlisted = Effect.succeed('{"weights":{"p/cheap":0.2,"p/other":0.8}}')
    const chain = setup({ strong: unlisted })
    expect(await run(chain.decisions.ask(question))).toBeUndefined()
    expect(chain.decision()).toMatchObject({
      status: "failed",
      source: "rule",
      answeredBy: "none",
      chosen: "none",
      detail:
        "No model answered: a/first error (the host is down); b/second error (the host is down); s/strong#low invalid",
    })
    expect(chain.kept.size).toBe(0)
  })

  test("with nobody to ask, nothing is asked and the line names the settings", async () => {
    const chain = setup({ chain: [] })
    expect(await run(chain.decisions.ask(question))).toBeUndefined()
    expect(chain.asked).toEqual([])
    expect(chain.decision().detail).toContain("lean.decision.chain")
  })

  test("one decision model is enough", async () => {
    const chain = setup({ chain: ["a/first"], models: { "a/first": good } })
    expect((await run(chain.decisions.ask(question)))!.answeredBy).toBe("a/first")
  })

  test("secrets are removed before any model is asked and before anything is written", async () => {
    const secret = `sk-made-up-key-for-tests-${"0".repeat(10)}`
    const chain = setup({ strong: goodText })
    await run(
      chain.decisions.ask({
        ...question,
        question: `Who fixes ${secret}?`,
        input: { task: `use ${secret}`, nested: [{ api_key: "made-up-value" }] },
        questions: question.questions.map((item) => ({ ...item, text: `${item.text} ${secret}` })),
        excluded: [{ value: "p/dear", weight: 0, excluded: `refused ${secret}` }],
      }),
    )
    expect(chain.asked).toHaveLength(3)
    const seen = JSON.stringify([chain.asked, chain.lines, [...chain.kept]])
    expect(seen).not.toContain(secret)
    expect(seen).not.toContain("made-up-value")
    expect(seen).toContain("[removed]")
  })

  test("a stored answer carries the time it was asked", async () => {
    const chain = setup({ models: { "a/first": good } })
    const decided = await run(chain.decisions.ask(question))
    expect(chain.kept.get(ANSWER + decided!.inputHash)).toMatchObject({ at: expect.any(Number) })
  })

  test("the first question starts the cleanup once, no question starts none", async () => {
    const chain = setup({ models: { "a/first": good } })
    await run(chain.decisions.ask({ ...question, questions: [] }))
    expect(chain.scans).toEqual([])
    await run(chain.decisions.ask(question))
    expect(chain.scans.map((options) => options.prefix)).toEqual([ANSWER, LINE])
    await run(chain.decisions.ask(question))
    expect(chain.scans).toHaveLength(2)
  })

  test("a storage whose scan fails still gives the answer", async () => {
    const chain = setup({
      models: { "a/first": good },
      scan: () => Effect.die(new Error("the storage is down")),
    })
    const decided = await run(chain.decisions.ask(question))
    expect(decided).toMatchObject({ chosen: "p/cheap", answeredBy: "a/first", source: "decision" })
  })

  test("with replay the same input gets the stored answer and no model is asked", async () => {
    const chain = setup({ models: { "a/first": good } })
    const first = await run(chain.decisions.ask(question))
    await run(chain.decisions.ask(question))
    expect(chain.asked).toHaveLength(2)

    chain.state.replay = true
    const reordered = { ...question, input: { files: ["a.ts"], task: "fix the test" }, session: "ses_2" }
    const again = await run(chain.decisions.ask(reordered))
    expect(chain.asked).toHaveLength(2)
    expect(again).toMatchObject({ chosen: "p/cheap", answeredBy: "a/first", source: "replay", attempts: [] })
    expect(again!.inputHash).toBe(first!.inputHash)
    expect(chain.decision()).toMatchObject({ source: "replay", session: "ses_2" })

    const other = await run(chain.decisions.ask({ ...question, input: { task: "another task" } }))
    expect(other).toMatchObject({ source: "decision" })
    expect(other!.inputHash).not.toBe(first!.inputHash)
    expect(chain.asked).toHaveLength(3)
  })

  const tokens = (input: number, output: number) => ({ input, cacheRead: 0, cacheWrite: 0, output, reasoning: 0 })
  const bills = {
    "a/first": { cost: 0.25, tokens: { input: 100, output: 10 } },
    "b/second": { cost: 0.5, tokens: { input: 200, output: 20 } },
    "s/strong": { cost: 2, tokens: { input: 1000, output: 300 } },
  }
  const invalid = chances({ "p/cheap": 0.9 })

  test("the line holds what every decision model used, an unusable answer included", async () => {
    const chain = setup({ models: { "a/first": invalid, "b/second": good }, bills })
    await run(chain.decisions.ask(question))
    expect(chain.decision()).toMatchObject({ used: { tokens: tokens(300, 30), costUsd: 0.75 } })
  })

  test("the answer of the strong model has its tokens and cost on its own line only", async () => {
    const chain = setup({ models: { "a/first": invalid }, strong: goodText, bills })
    await run(chain.decisions.ask(question))
    const call = chain.lines.find((line) => line.kind === "model")
    expect(call).toMatchObject({ purpose: "decision_fallback", tokens: tokens(1000, 300), costUsd: 2 })
    expect(chain.decision()).toMatchObject({ source: "strong", used: { tokens: tokens(100, 10), costUsd: 0.25 } })
  })

  test("a replayed answer says what it used when it was asked, the strong model included", async () => {
    const chain = setup({ models: { "a/first": invalid }, strong: goodText, bills })
    await run(chain.decisions.ask(question))
    chain.state.replay = true
    await run(chain.decisions.ask(question))
    expect(chain.asked).toHaveLength(3)
    expect(chain.decision()).toMatchObject({ source: "replay", used: { tokens: tokens(1100, 310), costUsd: 2.25 } })
  })

  test("an unknown cost is left out, never written as a part of it", async () => {
    const partly = { ...bills, "a/first": { tokens: { input: 100 } } }
    const chain = setup({ models: { "a/first": invalid, "b/second": good }, bills: partly })
    await run(chain.decisions.ask(question))
    expect(chain.decision()).toHaveProperty("used", { tokens: tokens(300, 20) })
    const silent = setup({ models: { "a/first": good } })
    await run(silent.decisions.ask(question))
    expect(silent.decision()).not.toHaveProperty("used")
  })

  test("the outcome is the same line written again", async () => {
    const chain = setup({ models: { "a/first": good } })
    const decided = await run(chain.decisions.ask(question))
    const written = chain.decision()
    await run(chain.decisions.outcome(decided!.id, { verdict: "wrong", why: "the checks failed", id: "line_9" }))
    expect(chain.lines).toHaveLength(2)
    expect(chain.decision()).toEqual({
      ...written,
      outcome: { verdict: "wrong", why: "the checks failed", id: "line_9" },
    } as typeof written)
    await run(chain.decisions.outcome("unknown", { verdict: "right" }))
    expect(chain.lines).toHaveLength(2)
  })

  test("a denied strong model gets no request, no line of its own and gives no answer", async () => {
    const chain = setup({ strong: goodText, deny: ["s/strong"] })
    expect(await run(chain.decisions.ask(question))).toBeUndefined()
    expect(chain.asked.map((call) => call.model)).toEqual(["a/first", "b/second"])
    expect(chain.lines.map((line) => line.kind)).toEqual(["decision"])
    expect(chain.decision()).toMatchObject({
      status: "failed",
      answeredBy: "none",
      attempts: [
        { model: "a/first", ms: 0, result: "error" },
        { model: "b/second", ms: 0, result: "error" },
        { model: "s/strong#low", ms: 0, result: "error" },
      ],
      detail: expect.stringContaining("s/strong#low error (s/strong#low is in lean.router.deny)"),
    })
  })

  test("a denied decision model is skipped and only the next one gets a request", async () => {
    const chain = setup({ models: { "a/first": good, "b/second": good }, deny: ["a/first"] })
    const decided = await run(chain.decisions.ask(question))
    expect(chain.asked.map((call) => call.model)).toEqual(["b/second"])
    expect(decided).toMatchObject({ answeredBy: "b/second", source: "decision" })
    expect(decided!.attempts).toEqual([
      { model: "a/first", ms: 0, result: "error" },
      { model: "b/second", ms: 0, result: "ok" },
    ])
  })

  test("an entry that names only the provider or one effort counts", async () => {
    for (const entry of ["s", "s/strong#low"]) {
      const chain = setup({ strong: goodText, deny: ["a", entry] })
      expect(await run(chain.decisions.ask(question))).toBeUndefined()
      expect(chain.asked.map((call) => call.model)).toEqual(["b/second"])
      expect(chain.decision()).toMatchObject({
        detail: expect.stringContaining("a/first error (a/first is in lean.router.deny)"),
      })
    }
  })

  test("with an empty deny list every model is asked as before", async () => {
    const chain = setup({ strong: goodText, deny: [] })
    expect(await run(chain.decisions.ask(question))).toMatchObject({ answeredBy: "s/strong#low" })
    expect(chain.asked.map((call) => call.model)).toEqual(["a/first", "b/second", "s/strong"])
  })

  test("a change of the deny list counts at the next question, and a stored answer still replays", async () => {
    const chain = setup({ models: { "a/first": good }, replay: true })
    await run(chain.decisions.ask(question))
    chain.state.deny = ["a", "b"]
    expect(await run(chain.decisions.ask(question))).toMatchObject({ answeredBy: "a/first", source: "replay" })
    chain.state.replay = false
    expect(await run(chain.decisions.ask(question))).toBeUndefined()
    expect(chain.asked.map((call) => call.model)).toEqual(["a/first"])
  })

  test("stopping the caller stops the chain instead of counting a failed model", async () => {
    const chain = setup({ models: { "a/first": Effect.never, "b/second": good } })
    await run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(chain.decisions.ask(question))
        yield* TestClock.adjust("1 second")
        yield* Fiber.interrupt(fiber)
      }),
    )
    expect(chain.asked.map((call) => call.model)).toEqual(["a/first"])
    expect(chain.lines).toEqual([])
  })
})
