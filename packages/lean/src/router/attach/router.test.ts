import { expect, test } from "bun:test"
import { Model } from "@vaxon/schema/model"
import { DateTime, Effect, Fiber, Queue, Stream } from "effect"
import { TestClock } from "effect/testing"
import type { Allowance, Lean, Register } from "../../lean.js"
import { type Ask, type Attempt, type ChoiceInput, LeanServices, type Services } from "../../services.js"
import { LeanSettings, type Settings } from "../../settings.js"
import { LeanChoice } from "../choice/index.js"
import { budgeted, register } from "./index.js"
import { LeanRouteTask } from "./task.js"

interface Price {
  readonly unpriced?: boolean
  /** Dollars for a million tokens written into the cache. */
  readonly write?: number
}

const info = (id: string, variants: string[] = [], price = 1, more: Price = {}) => ({
  id,
  providerID: "test",
  type: "chat",
  variants: variants.map((variant) => ({ id: variant })),
  cost: more.unpriced ? [] : [{ input: price, output: 2 * price, cache: { read: 0.1, write: more.write ?? 1 } }],
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  limit: { context: 100_000, output: 10_000 },
})

type LeanAllowance = Allowance & { readonly signIn?: true }

interface World {
  readonly mode?: Settings["router"]["mode"]
  readonly router?: Partial<Settings["router"]>
  readonly services?: Partial<Services>
  readonly models?: readonly string[]
  readonly budget?: Partial<Settings["budget"]>
  /** Dollars for a million tokens of input, by model; 1 without an entry. */
  readonly prices?: Record<string, number>
  readonly sessions?: Record<
    string,
    {
      parentID?: string
      agent?: string
      model?: string
      metadata?: Record<string, unknown>
      fork?: { sessionID: string }
      time?: { busy?: DateTime.Utc; idle?: DateTime.Utc }
    }
  >
  readonly picked?: Record<string, string>
  /** The engine never finishes setting a model. */
  readonly stuck?: boolean
  /** Models of agents: from a `.jsonc` file and from the engine's own settings. */
  readonly files?: Record<string, string>
  readonly agents?: Record<string, string>
  /** The `allowed_models` of agent files. */
  readonly lists?: Record<string, readonly string[]>
  /** What the user answers to a question. */
  readonly answer?: "continue" | "stop"
  /** Models without any price, and the price of writing the cache. */
  readonly unpriced?: readonly string[]
  readonly writes?: Record<string, number>
  /** What the engine tells of subscriptions and sign-ins. */
  readonly windows?: readonly LeanAllowance[]
  /** Tokens the conversation holds, on the model of the session. */
  readonly talk?: number
  readonly limits?: boolean
}

/** The parts of the tool the router touches, kept in memory. */
function world(options: World = {}) {
  const sessions: Record<string, any> = Object.fromEntries(
    Object.entries(options.sessions ?? { ses_1: {} }).map(([id, value]) => [
      id,
      { id, time: {}, ...value, ...(value.model ? { model: Model.Ref.parse(value.model) } : {}) },
    ]),
  )
  const switched: string[] = []
  const written: any[] = []
  const forms: any[] = []
  const synthetic: any[] = []
  const asks: Ask[] = []
  const stored = new Map<string, unknown>()
  const hooks: Record<string, (event: any) => Effect.Effect<void>> = {}
  const events = Effect.runSync(Queue.unbounded<{ type: string; data: { sessionID: string; error?: unknown } }>())
  const settings: Settings = {
    ...LeanSettings.DEFAULTS,
    router: { ...LeanSettings.DEFAULTS.router, mode: options.mode ?? "auto", strong: "test/strong", ...options.router },
    budget: { ...LeanSettings.DEFAULTS.budget, ...options.budget },
    limits: { ...LeanSettings.DEFAULTS.limits, enabled: options.limits ?? false },
  }
  const services: Record<string, any> = {
    ...LeanServices.INERT,
    choice: {
      shortlist: (input: ChoiceInput) => ({ options: input.candidates.filter((item) => item.connected), excluded: [] }),
      pick: (_input: ChoiceInput, weights: ReadonlyMap<string, number>) => ({
        model: [...weights].toSorted((left, right) => right[1] - left[1])[0]![0],
        why: "best weight",
      }),
    },
    decisions: {
      ask: (ask: Ask) =>
        Effect.sync(() => {
          asks.push(ask)
          return {
            id: `dec_${asks.length}`,
            chosen: ask.rule.choose(new Map(ask.questions.map((item) => [item.value, item.value.length]))),
            weights: new Map([["test/cheap", 1]]),
            inputHash: "hash",
            attempts: [],
            answeredBy: "test/decision",
            source: "decision" as const,
          }
        }),
      outcome: () => Effect.void,
    },
    log: {
      ...LeanServices.INERT.log,
      write: (entry: any) => Effect.sync(() => (written.push(entry), "line")),
    },
    ...options.services,
  }
  const lean = {
    settings: () => settings,
    services,
    provide: (name: string, service: unknown) => Effect.sync(() => void (services[name] = service)),
    picked: (id: string) => Effect.succeed(options.picked?.[id]),
    agentFile: (agent: string) =>
      options.files?.[agent] || options.lists?.[agent]
        ? { model: options.files?.[agent], allowed_models: options.lists?.[agent] }
        : undefined,
    host: { allowances: () => Effect.succeed(options.windows ?? []) },
    ctx: {
      storage: {
        get: (key: string) => Effect.succeed(stored.get(key)),
        set: (key: string, value: unknown) => Effect.sync(() => void stored.set(key, value)),
        remove: (key: string) => Effect.sync(() => void stored.delete(key)),
      },
      event: { subscribe: () => Stream.fromQueue(events) },
      model: {
        list: () =>
          Effect.succeed({
            data: (options.models ?? ["strong", "cheap"]).map((id) =>
              info(id, [], options.prices?.[id], {
                unpriced: options.unpriced?.includes(id),
                write: options.writes?.[id],
              }),
            ),
          }),
        default: () => Effect.succeed({ data: info("strong") }),
      },
      agent: {
        list: () =>
          Effect.succeed({
            data: Object.entries(options.agents ?? {}).map(([id, model]) => ({ id, model: Model.Ref.parse(model) })),
          }),
      },
      session: {
        hook: (name: string, callback: (event: any) => Effect.Effect<void>) =>
          Effect.sync(() => ((hooks[name] = callback), { dispose: Effect.void })),
        get: (input: { sessionID: string }) => Effect.succeed(sessions[input.sessionID]),
        switchModel: (input: { sessionID: string; model: Model.Ref }) =>
          options.stuck
            ? Effect.never
            : Effect.sync(() => {
                const session = sessions[input.sessionID]
                session.model = input.model
                switched.push(`${input.model.providerID}/${input.model.id}`)
              }),
        context: (input: { sessionID: string }) =>
          Effect.succeed(
            options.talk
              ? [
                  {
                    type: "assistant",
                    model: sessions[input.sessionID].model,
                    tokens: { input: options.talk, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                  },
                ]
              : [],
          ),
        synthetic: (input: unknown) => Effect.sync(() => void synthetic.push(input)),
        form: {
          create: (input: any) => Effect.sync(() => (forms.push(input), { id: "frm_1" })),
          get: () =>
            Effect.succeed({
              state: options.answer
                ? { status: "answered", answer: { answer: options.answer } }
                : { status: "cancelled" },
            }),
          cancel: () => Effect.void,
        },
      },
    },
  } as unknown as Lean.Lean
  const send = (id = "ses_1", text = "add a button", metadata?: Record<string, unknown>) =>
    Effect.suspend(() =>
      hooks.prompt!({ sessionID: id, messageID: "msg_1", prompt: { text }, metadata, delivery: "steer" }),
    )
  return {
    hooks,
    lean,
    services: services as Services,
    sessions,
    switched,
    written,
    forms,
    synthetic,
    asks,
    events,
    send,
  }
}

const run = <A>(effect: Effect.Effect<A, unknown, any>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(TestClock.layer())) as Effect.Effect<A>)

const start = (options: World = {}) => {
  const it = world(options)
  return { ...it, run: <A>(body: Effect.Effect<A>) => run(register(it.lean).pipe(Effect.andThen(body))) }
}

const chosen = (written: any[]) => written.filter((line) => line.kind === "decision").map((line) => line.chosen)

test("in auto mode the decision model is asked and the model is set before the message goes on", async () => {
  const it = start()
  await it.run(it.send())
  expect(it.asks).toHaveLength(1)
  expect(it.asks[0]).toMatchObject({ point: "route", agent: "build" })
  expect(it.switched).toEqual(["test/strong"])
  expect(await Effect.runPromise(it.services.router.current("ses_1"))).toMatchObject({
    model: "test/strong",
    pickedBy: "router",
    decisionId: "dec_1",
  })
})

test("a subagent is routed as one, with its parent", async () => {
  const it = start({ sessions: { ses_1: {}, ses_2: { parentID: "ses_1", agent: "general" } } })
  await it.run(it.send("ses_2"))
  expect(it.asks[0]).toMatchObject({ point: "subagent", parentId: "ses_1", agent: "general" })
  expect(it.switched).toHaveLength(1)
})

test("a subagent that was started with a model of its own keeps it", async () => {
  const it = start({
    sessions: { ses_1: { model: "test/strong" }, ses_2: { parentID: "ses_1", model: "test/cheap" } },
  })
  await it.run(it.send("ses_2"))
  expect(it.switched).toEqual([])
  expect(it.asks).toEqual([])
})

test("a subagent of a session with persistent reasoning is routed, although it does not inherit that", async () => {
  const it = start({
    sessions: { ses_1: { model: "test/cheap#persistent" }, ses_2: { parentID: "ses_1", model: "test/cheap" } },
  })
  await it.run(it.send("ses_2"))
  expect(it.switched).toEqual(["test/strong"])
})

test("a model picked by hand wins, also when the session is on another one", async () => {
  const it = start({ sessions: { ses_1: { model: "test/strong" } }, picked: { ses_1: "test/cheap#high" } })
  await it.run(it.send())
  expect(it.switched).toEqual([])
  expect(it.asks).toEqual([])
  expect(await Effect.runPromise(it.services.router.current("ses_1"))).toMatchObject({
    model: "test/cheap#high",
    pickedBy: "user",
  })
})

test("a default the interface sent is no pick", async () => {
  const it = start({ sessions: { ses_1: { model: "test/cheap" } } })
  await it.run(it.send())
  expect(it.switched).toEqual(["test/strong"])
})

test("the model of an agent file or of the agent's settings is left alone", async () => {
  for (const options of [{ files: { build: "test/cheap" } }, { agents: { build: "test/cheap" } }]) {
    const it = start(options)
    await it.run(it.send())
    expect(it.switched).toEqual([])
    expect(it.asks).toEqual([])
  }
})

test("an agent that comes with a model gets it back after the router had set one", async () => {
  const it = start({ files: { plan: "test/cheap" } })
  await it.run(
    Effect.gen(function* () {
      yield* it.send()
      it.sessions.ses_1.agent = "plan"
      yield* it.send()
    }),
  )
  expect(it.switched).toEqual(["test/strong", "test/cheap"])
})

test("an agent gets its own model back although the router itself may not choose it", async () => {
  const it = start({ files: { plan: "test/cheap" }, router: { deny: ["test/cheap"] } })
  await it.run(
    Effect.gen(function* () {
      yield* it.send()
      it.sessions.ses_1.agent = "plan"
      yield* it.send()
    }),
  )
  expect(it.switched).toEqual(["test/strong", "test/cheap"])
})

test("the memory agent's session and what the checks send back are not routed", async () => {
  const it = start({ sessions: { ses_1: {}, ses_2: { agent: "memory" } } })
  const settings = it.lean.settings() as any
  settings.memory = { ...settings.memory, enabled: true }
  await it.run(it.send("ses_2").pipe(Effect.andThen(it.send("ses_1", "fix it", { source: "checks" }))))
  expect(it.switched).toEqual([])
  expect(it.asks).toEqual([])
})

test("a session of the memory agent is not routed, whatever its agent is called", async () => {
  const metadata = { source: "memory", session: "ses_1" }
  const it = start({ sessions: { ses_1: {}, ses_2: { agent: "reader", metadata } } })
  await it.run(it.send("ses_2"))
  expect(it.asks).toEqual([])
  expect(it.switched).toEqual([])
  expect(it.written).toEqual([])
})

test("in log mode the choice is asked for and never set, also when the router fails", async () => {
  const it = start({ mode: "log" })
  await it.run(it.send())
  expect(it.asks).toHaveLength(1)
  const broken = start({
    mode: "log",
    services: { decisions: { ask: () => Effect.die("broken"), outcome: () => Effect.void } },
  })
  await broken.run(broken.send())
  expect([...it.switched, ...broken.switched]).toEqual([])
  expect(chosen(broken.written)).toHaveLength(1)
})

test("in fixed mode the written model is set without a question, and another kind goes back", async () => {
  const it = start({
    mode: "fixed",
    router: { fixed: { review: "test/cheap" } },
    sessions: { ses_1: { model: "test/strong" } },
  })
  await it.run(it.send("ses_1", "review this").pipe(Effect.andThen(it.send("ses_1", "add a button"))))
  expect(it.asks).toEqual([])
  expect(it.switched).toEqual(["test/cheap", "test/strong"])
})

test("in fixed mode a session goes back to the last model that was not the router's", async () => {
  const it = start({
    mode: "fixed",
    models: ["strong", "cheap", "other"],
    router: { fixed: { review: "test/cheap" } },
    sessions: { ses_1: { model: "test/strong" } },
  })
  await it.run(
    Effect.gen(function* () {
      yield* it.send("ses_1", "review this")
      it.sessions.ses_1.model = Model.Ref.parse("test/other")
      yield* it.send("ses_1", "review this")
      yield* it.send("ses_1", "add a button")
    }),
  )
  expect(it.switched).toEqual(["test/cheap", "test/cheap", "test/other"])
})

test("a path named in risk_paths sends the task to the strong model in fixed mode", async () => {
  const it = start({
    mode: "fixed",
    router: { risk_paths: ["vault/**"] },
    sessions: { ses_1: { model: "test/cheap" } },
  })
  await it.run(it.send("ses_1", "update vault/store.ts"))
  expect(it.switched).toEqual(["test/strong"])
  expect(LeanRouteTask.describe({ text: "add a button", agent: "build", attached: [], riskPaths: [] }).risk).toBe(
    "normal",
  )
})

const failing = { ask: () => Effect.die("broken"), outcome: () => Effect.void }

test("when the router fails the strong model works, and the log says so", async () => {
  const it = start({ sessions: { ses_1: { model: "test/cheap" } }, services: { decisions: failing } })
  await it.run(it.send())
  expect(it.switched).toEqual(["test/strong"])
  expect(chosen(it.written)).toEqual(["test/strong"])
})

test("when the strong model cannot be set either, the session keeps its own and both are logged", async () => {
  const it = start({
    models: ["cheap"],
    sessions: { ses_1: { model: "test/cheap" } },
    services: { decisions: failing },
  })
  await it.run(it.send())
  expect(it.switched).toEqual([])
  expect(it.written.map((line) => [line.status, line.chosen, line.detail])).toEqual([
    ["failed", "test/cheap", "the router failed; the strong model cannot be set"],
  ])
})

test("when no decision model answers the strong model does the task", async () => {
  const it = start({ services: { decisions: { ask: () => Effect.succeed(undefined), outcome: () => Effect.void } } })
  await it.run(it.send())
  expect(it.switched).toEqual(["test/strong"])
})

const silent = { ask: () => Effect.succeed(undefined), outcome: () => Effect.void }

test("when no decision model answers an agent with a list stays on it", async () => {
  const it = start({ lists: { build: ["test/cheap"] }, services: { decisions: silent } })
  await it.run(it.send())
  expect(it.switched).toEqual(["test/cheap"])
  expect(chosen(it.written)).toEqual(["test/cheap"])
  expect(await Effect.runPromise(it.services.router.current("ses_1"))).toMatchObject({ model: "test/cheap" })
})

test("when no decision model answers the strong model must fit the task and the project", async () => {
  const spentMost = { ...LeanServices.INERT.limits, project: () => Effect.succeed(1) }
  for (const options of [
    { budget: { per_task: 0.1 }, services: { decisions: silent } },
    { budget: { per_task: 100, per_project: 1.1 }, services: { decisions: silent, limits: spentMost } },
  ]) {
    const it = start({ ...options, prices: { strong: 100 } })
    await it.run(it.send())
    expect(it.switched).toEqual(["test/cheap"])
  }
})

test("when no decision model answers and nothing else is allowed the session keeps its own model", async () => {
  const it = start({
    models: ["strong"],
    lists: { build: ["test/gone"] },
    sessions: { ses_1: { model: "test/own" } },
    services: { decisions: silent },
  })
  await it.run(it.send())
  expect(it.switched).toEqual([])
  expect(it.written.map((line) => [line.status, line.chosen])).toEqual([["failed", "test/own"]])
})

test("when the router fails an agent with a list, or a denied strong model, keeps the session's own model", async () => {
  for (const options of [{ lists: { build: ["test/cheap"] } }, { router: { deny: ["test/strong"] } }]) {
    const it = start({ ...options, sessions: { ses_1: { model: "test/cheap" } }, services: { decisions: failing } })
    await it.run(it.send())
    expect(it.switched).toEqual([])
    expect(it.written.map((line) => [line.status, line.chosen, line.detail])).toEqual([
      ["failed", "test/cheap", "the router failed; the strong model cannot be set"],
    ])
  }
  const listed = start({ lists: { build: ["test/cheap", "test/strong"] }, services: { decisions: failing } })
  await listed.run(listed.send())
  expect(listed.switched).toEqual(["test/strong"])
})

test("a router that hangs gives up after 14 seconds and the message goes on to the strong model", async () => {
  const it = start({ services: { decisions: { ask: () => Effect.never, outcome: () => Effect.void } } })
  await it.run(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(it.send(), { startImmediately: true })
      yield* TestClock.adjust("13 seconds")
      expect(it.switched).toEqual([])
      yield* TestClock.adjust("2 seconds")
      yield* Fiber.join(fiber)
    }),
  )
  expect(it.switched).toEqual(["test/strong"])
})

test("when setting the strong model hangs too, the message goes on and the log says so", async () => {
  const it = start({ stuck: true, sessions: { ses_1: { model: "test/cheap" } } })
  await it.run(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(it.send(), { startImmediately: true })
      yield* TestClock.adjust("15 seconds")
      yield* Fiber.join(fiber)
    }),
  )
  expect(it.switched).toEqual([])
  expect(it.written.map((line) => [line.status, line.chosen, line.detail])).toEqual([
    ["failed", "test/cheap", "the router took too long; the strong model cannot be set"],
  ])
  expect(await Effect.runPromise(it.services.router.current("ses_1"))).toBeUndefined()
})

test("a model picked while the router still decides is not replaced", async () => {
  for (const fails of [false, true]) {
    const picked: Record<string, string> = {}
    const it = start({
      sessions: { ses_1: { model: "test/cheap" } },
      picked,
      services: {
        decisions: {
          ask: () =>
            Effect.suspend(() => {
              picked.ses_1 = "test/cheap"
              return fails ? Effect.die("broken") : Effect.succeed(undefined)
            }),
          outcome: () => Effect.void,
        },
      },
    })
    await it.run(it.send())
    expect(it.switched).toEqual([])
  }
})

const spentAll = { ...LeanServices.INERT.limits, project: () => Effect.succeed(50) }

test("a used up project budget stops the message and asks; it never goes to the strong model", async () => {
  const it = start({ services: { limits: spentAll } })
  await expect(it.run(it.send())).rejects.toThrow("The router stopped this message")
  expect(it.forms).toHaveLength(1)
  expect(it.switched).toEqual([])
  expect(it.asks).toEqual([])
  expect(it.written.find((line) => line.kind === "stop")).toMatchObject({ reason: "limit", limit: "per_project" })
})

test("a user who says continue gets the message through on the session's own model", async () => {
  const it = start({ services: { limits: spentAll }, answer: "continue", sessions: { ses_1: { model: "test/cheap" } } })
  await it.run(it.send())
  expect(it.forms[0].fields[0].title).toContain("test/cheap")
  expect(it.switched).toEqual([])
})

test("when nothing good enough fits the budget of the task, the user is asked", async () => {
  const it = start({
    services: {
      choice: {
        shortlist: () => ({ options: [], excluded: [], stop: "no model fits $0.5 for a task" }),
        pick: () => ({ model: "test/strong", why: "" }),
      },
    },
  })
  await expect(it.run(it.send())).rejects.toThrow("no model fits")
  expect(it.switched).toEqual([])
})

const stopping = {
  shortlist: (input: ChoiceInput) => ({ options: input.candidates, excluded: [] }),
  pick: () => ({ model: "test/strong", why: "nothing good enough", stop: "nothing good enough, and no money" }),
}

test("when the choice after a decision is a stop, the user is asked and nothing is set", async () => {
  const it = start({ services: { choice: stopping } })
  await expect(it.run(it.send())).rejects.toThrow("no money")
  expect(it.asks).toHaveLength(1)
  expect(it.forms).toHaveLength(1)
  expect(it.switched).toEqual([])
  expect(await Effect.runPromise(it.services.router.current("ses_1"))).toBeUndefined()
})

test("in log mode a stop after a decision is only written down", async () => {
  const it = start({ mode: "log", services: { choice: stopping }, sessions: { ses_1: { model: "test/cheap" } } })
  await it.run(it.send())
  expect(it.forms).toEqual([])
  expect(it.written.map((line) => [line.rule, line.chosen])).toEqual([["budget", "test/cheap"]])
  expect(await Effect.runPromise(it.services.router.current("ses_1"))).toBeUndefined()
})

test("a model picked by hand while the router decides is not asked about", async () => {
  const picked: Record<string, string> = {}
  const it = start({ picked, services: { choice: stopping } })
  const ask = it.services.decisions.ask
  Object.assign(it.services.decisions, {
    ask: (input: Ask) => Effect.suspend(() => ((picked.ses_1 = "test/cheap"), ask(input))),
  })
  await it.run(it.send())
  expect(it.asks).toHaveLength(1)
  expect(it.forms).toEqual([])
  expect(it.switched).toEqual([])
})

test("when the router fails and the strong model is over the budget, the user is asked", async () => {
  for (const [budget, limit] of [
    [{ per_task: 0.1 }, "per_task"],
    [{ per_task: 100, per_project: 1 }, "per_project"],
  ] as const) {
    const it = start({ budget, prices: { strong: 100 }, services: { decisions: failing } })
    await expect(it.run(it.send())).rejects.toThrow("The router stopped this message")
    expect(it.switched).toEqual([])
    expect(it.written.find((line) => line.kind === "stop")).toMatchObject({ limit })
  }
})

test("when no decision model answers, writing the conversation into the strong model's cache counts too", async () => {
  // One try of the strong model costs $0.36 and the conversation $0.40, against $0.50 for a task.
  const tokens = { input: 100_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  const talk = [{ type: "assistant", tokens, model: Model.Ref.parse("test/cheap") }]
  for (const [perTask, expected] of [
    [0.5, "test/cheap"],
    [1, "test/strong"],
  ] as const) {
    const it = start({
      budget: { per_task: perTask },
      prices: { strong: 3 },
      sessions: { ses_1: { model: "test/cheap" } },
      services: { decisions: silent },
    })
    const list = it.lean.ctx.model.list
    Object.assign(it.lean.ctx.session, { context: () => Effect.succeed(talk) })
    Object.assign(it.lean.ctx.model, {
      list: () =>
        list().pipe(
          Effect.map((result) => ({
            ...result,
            data: result.data.map((model) => ({
              ...model,
              cost: model.cost.map((cost) => ({ ...cost, cache: { ...cost.cache, write: 4 } })),
            })),
          })),
        ),
    })
    await it.run(it.send())
    expect(it.switched).toEqual([expected])
  }
})

const unlisted = { lists: { build: ["test/gone", "test/denied", "test/cheap"] }, models: ["strong", "denied", "cheap"] }

/** Each way to a model that is not on the agent's list. */
const ways: Record<string, { readonly text?: string; readonly options: World }> = {
  "the fixed choice of a kind": {
    text: "review this",
    options: { mode: "fixed", router: { fixed: { review: "test/strong" }, deny: ["test/denied"] } },
  },
  "the risk rule in fixed mode": {
    text: "change the login",
    options: { mode: "fixed", router: { deny: ["test/denied"] } },
  },
  "what the choice rule decides": {
    options: {
      services: {
        choice: {
          shortlist: (input) => ({
            options: input.candidates.filter((item) => item.name === "test/cheap"),
            excluded: [],
            decided: { model: "test/strong", why: "decided" },
          }),
          pick: () => ({ model: "test/strong", why: "" }),
        },
      },
    },
  },
  "what the choice rule picks": {
    options: {
      services: {
        choice: {
          shortlist: (input) => ({
            options: input.candidates.filter((item) => item.name === "test/cheap"),
            excluded: [],
          }),
          pick: () => ({ model: "test/strong", why: "picked" }),
        },
      },
    },
  },
}

test.each(Object.keys(ways))("an agent's list holds for %s", async (way) => {
  const { text, options } = ways[way]!
  const it = start({ ...options, ...unlisted })
  await it.run(it.send("ses_1", text))
  expect(it.switched).toEqual(["test/cheap"])
  expect(chosen(it.written)).toEqual(["test/cheap"])
  expect(it.written[0].detail).toContain("test/strong is not on the agent's list")
  expect(await Effect.runPromise(it.services.router.current("ses_1"))).toMatchObject({ model: "test/cheap" })

  const none = start({
    ...options,
    models: ["strong"],
    lists: { build: ["test/gone"] },
    sessions: { ses_1: { model: "test/own" } },
  })
  await none.run(none.send("ses_1", text))
  expect(none.switched).toEqual([])
  expect(none.written.map((line) => [line.status, line.chosen])).toEqual([["failed", "test/own"]])

  const listed = start({ ...options, lists: { build: ["test/cheap", "test/strong"] } })
  await listed.run(listed.send("ses_1", text))
  expect(listed.switched).toEqual(["test/strong"])
})

test("with the real choice rule work with a high risk stays on an agent's list", async () => {
  const it = start({ lists: { build: ["test/cheap"] }, services: { choice: LeanChoice } })
  await it.run(it.send("ses_1", "change the login"))
  expect(it.asks).toEqual([])
  expect(it.switched).toEqual(["test/cheap"])
})

test("a model on an agent's list without an effort stands for all its efforts", async () => {
  const it = start({
    mode: "fixed",
    router: { fixed: { review: "test/strong#default" } },
    lists: { build: ["test/cheap", "test/strong"] },
  })
  await it.run(it.send("ses_1", "review this"))
  expect(it.switched).toEqual(["test/strong"])
})

test("escalation hands the task to the strong model once, with a note", async () => {
  const it = start({ sessions: { ses_1: { model: "test/cheap" } } })
  await it.run(
    Effect.gen(function* () {
      expect(yield* it.services.router.escalate("ses_1", "the test still fails")).toBe(true)
      expect(yield* it.services.router.escalate("ses_1", "again")).toBe(false)
    }),
  )
  expect(it.switched).toEqual(["test/strong"])
  expect(it.synthetic).toEqual([
    expect.objectContaining({
      metadata: { source: "checks" },
      resume: false,
      text: expect.stringContaining("still fails"),
    }),
  ])
})

test("an agent with a list is escalated only to a model on it, and the log says so", async () => {
  const session = { ses_1: { model: "test/cheap" } }
  const it = start({ sessions: session, lists: { build: ["test/cheap"] } })
  await it.run(
    Effect.gen(function* () {
      expect(yield* it.services.router.escalate("ses_1", "x")).toBe(false)
    }),
  )
  expect(it.switched).toEqual([])
  expect(it.synthetic).toEqual([])
  expect(it.written).toEqual([expect.objectContaining({ status: "failed", chosen: "test/cheap" })])
  const listed = start({ sessions: session, lists: { build: ["test/cheap", "test/strong"] } })
  await listed.run(
    Effect.gen(function* () {
      expect(yield* listed.services.router.escalate("ses_1", "x")).toBe(true)
    }),
  )
})

test("a message during a running, escalated task keeps the strong model and allows no second escalation", async () => {
  for (const mode of ["auto", "fixed"] as const) {
    const it = start({ mode, router: { allowed: ["test/cheap"] }, sessions: { ses_1: { model: "test/cheap" } } })
    await it.run(
      Effect.gen(function* () {
        expect(yield* it.services.router.escalate("ses_1", "x")).toBe(true)
        it.sessions.ses_1.time = { busy: DateTime.makeUnsafe(2), idle: DateTime.makeUnsafe(1) }
        yield* it.send("ses_1", "also rename it")
        expect(yield* it.services.router.current("ses_1")).toMatchObject({ pickedBy: "escalation" })
        it.sessions.ses_1.model = Model.Ref.parse("test/cheap")
        expect(yield* it.services.router.escalate("ses_1", "x")).toBe(false)
        it.sessions.ses_1.time = { busy: DateTime.makeUnsafe(2), idle: DateTime.makeUnsafe(3) }
        yield* it.send("ses_1", "a new task")
        expect((yield* it.services.router.current("ses_1"))?.pickedBy).not.toBe("escalation")
      }),
    )
    expect(it.switched[0]).toBe("test/strong")
    expect(it.asks).toHaveLength(mode === "auto" ? 1 : 0)
  }
})

test("a message during a running, escalated task still stops at the project budget", async () => {
  const project = { spent: 0 }
  const it = start({
    sessions: { ses_1: { model: "test/cheap" } },
    services: { limits: { ...LeanServices.INERT.limits, project: () => Effect.sync(() => project.spent) } },
  })
  const sent = it.run(
    Effect.gen(function* () {
      expect(yield* it.services.router.escalate("ses_1", "x")).toBe(true)
      it.sessions.ses_1.time = { busy: DateTime.makeUnsafe(2) }
      project.spent = 50
      yield* it.send("ses_1", "also rename it")
    }),
  )
  await expect(sent).rejects.toThrow("The router stopped this message")
})

test("a running, escalated task does not keep a model that a new agent may not use", async () => {
  const it = start({ lists: { plan: ["test/cheap"] }, sessions: { ses_1: { model: "test/cheap" } } })
  await it.run(
    Effect.gen(function* () {
      yield* it.services.router.escalate("ses_1", "x")
      it.sessions.ses_1.time = { busy: DateTime.makeUnsafe(2) }
      it.sessions.ses_1.agent = "plan"
      yield* it.send()
    }),
  )
  expect(it.asks).toHaveLength(1)
})

test("secrets are removed from the task, the file names and the note of an escalation", async () => {
  const secret = `sk-${"a1b2c3d4".repeat(3)}`
  const it = start({ sessions: { ses_1: { model: "test/cheap" } } })
  await it.run(
    Effect.gen(function* () {
      yield* it.send("ses_1", `fix src/${secret}.ts with token=${secret}`)
      it.sessions.ses_1.model = Model.Ref.parse("test/cheap")
      expect(yield* it.services.router.escalate("ses_1", `the call with ${secret} fails`)).toBe(true)
    }),
  )
  const input = it.asks[0]!.input as { task: string; files: string[] }
  expect(input.task).toContain("[removed]")
  expect(input.files).toEqual(["src/[removed].ts"])
  expect(it.synthetic[0].text).toContain("the call with [removed] fails")
  expect(JSON.stringify([it.asks, it.synthetic, it.written])).not.toContain(secret)
})

test("a new task can be escalated again, also when nothing is written for its kind", async () => {
  const it = start({ mode: "fixed", sessions: { ses_1: { model: "test/cheap" } } })
  await it.run(
    Effect.gen(function* () {
      expect(yield* it.services.router.escalate("ses_1", "x")).toBe(true)
      yield* it.send()
      expect(yield* it.services.router.escalate("ses_1", "x")).toBe(true)
    }),
  )
  expect(it.switched).toEqual(["test/strong", "test/cheap", "test/strong"])
})

test("there is no escalation before the set number of failures", async () => {
  const last = (returns: number) => ({
    ...LeanServices.INERT.checks,
    last: () => Effect.succeed({ returns } as never),
  })
  const early = start({ sessions: { ses_1: { model: "test/cheap" } }, services: { checks: last(0) } })
  await early.run(
    Effect.gen(function* () {
      expect(yield* early.services.router.escalate("ses_1", "x")).toBe(false)
    }),
  )
  const due = start({ sessions: { ses_1: { model: "test/cheap" } }, services: { checks: last(1) } })
  await due.run(
    Effect.gen(function* () {
      expect(yield* due.services.router.escalate("ses_1", "x")).toBe(true)
    }),
  )
})

test("no escalation over a pick, an agent's model, log mode or the budget", async () => {
  const session = { ses_1: { model: "test/cheap" } }
  const attempts = { ...LeanServices.INERT.log, attempts: () => Effect.succeed([{ task: 1, costUsd: 0.6 } as Attempt]) }
  for (const options of [
    { picked: { ses_1: "test/cheap" } },
    { files: { build: "test/cheap" } },
    { mode: "log" as const },
    { services: { limits: spentAll } },
    { services: { log: attempts } },
  ]) {
    const it = start({ sessions: session, ...options })
    await it.run(
      Effect.gen(function* () {
        expect(yield* it.services.router.escalate("ses_1", "x")).toBe(false)
      }),
    )
    expect(it.switched).toEqual([])
  }
})

test("a result that is kept late does not undo what a newer message set", async () => {
  const attempt = { id: "a1", task: 1, model: "test/cheap", endedAt: 2, verdict: "PROVEN" } as Attempt
  const it = start({
    services: {
      log: { ...LeanServices.INERT.log, attempts: () => Effect.succeed([attempt]) },
      scores: { ...LeanServices.INERT.scores, learn: () => Effect.sleep("1 second") },
    },
  })
  await it.run(
    Effect.gen(function* () {
      yield* Queue.offer(it.events, { type: "session.execution.succeeded", data: { sessionID: "ses_1" } })
      yield* TestClock.adjust("500 millis")
      yield* it.send()
      yield* TestClock.adjust("1 second")
      expect(yield* it.services.router.current("ses_1")).toMatchObject({ model: "test/strong" })
    }),
  )
})

test("a finished attempt goes to the scores once, and the decision hears how it went", async () => {
  const learned: unknown[] = []
  const outcomes: unknown[] = []
  const attempt = { id: "a1", task: 1, model: "test/strong", endedAt: 2, verdict: "PROVEN" } as Attempt
  const it = start({
    services: {
      log: { ...LeanServices.INERT.log, attempts: () => Effect.succeed([attempt]) },
      scores: { ...LeanServices.INERT.scores, learn: (value: unknown) => Effect.sync(() => void learned.push(value)) },
      decisions: {
        ask: (ask: Ask) =>
          Effect.succeed({
            id: "dec_1",
            chosen: "test/strong",
            weights: new Map(ask.questions.map((item) => [item.value, 1])),
            inputHash: "",
            attempts: [],
            answeredBy: "",
            source: "decision" as const,
          }),
        outcome: (id: string, outcome: unknown) => Effect.sync(() => void outcomes.push([id, outcome])),
      },
    },
  })
  const ended = { type: "session.execution.succeeded", data: { sessionID: "ses_1" } }
  await it.run(
    Effect.gen(function* () {
      yield* it.send()
      yield* Queue.offerAll(it.events, [ended, ended, { type: "session.deleted", data: { sessionID: "ses_1" } }])
      // The session is forgotten after both turn ends were handled.
      while (yield* it.services.router.current("ses_1")) yield* Effect.yieldNow
    }),
  )
  expect(learned).toHaveLength(1)
  expect(outcomes).toEqual([["dec_1", { verdict: "right" }]])
})

/** The ways a model that a subagent call names is refused; the parent runs on `test/cheap`. */
const refusals: Record<string, World> = {
  "is denied": { router: { deny: ["test/dear"] } },
  "is of a denied provider": { router: { deny: ["other"] }, sessions: named("other/dear") },
  "is not allowed": { router: { allowed: ["test/cheap", "test/strong"] } },
  "is not on the agent's own list": { lists: { general: ["test/cheap", "test/strong"] } },
  "costs more than a task may": { prices: { dear: 100 }, budget: { per_task: 1 } },
  "costs more than the project has left": { prices: { dear: 100 }, budget: { per_task: 100, per_project: 1 } },
}

function named(model: string, agent = "general"): NonNullable<World["sessions"]> {
  return { ses_1: { model: "test/cheap" }, ses_2: { parentID: "ses_1", agent, model } }
}

const current = (it: ReturnType<typeof start>, id: string) => {
  const model = it.sessions[id].model
  return `${model.providerID}/${model.id}`
}

test.each(Object.keys(refusals))("a model that a subagent call names is not used when it %s", async (why) => {
  for (const mode of ["auto", "fixed"] as const) {
    const it = start({ mode, models: ["strong", "cheap", "dear"], sessions: named("test/dear"), ...refusals[why] })
    await it.run(it.send("ses_2"))
    expect(current(it, "ses_2")).toBe(mode === "auto" ? "test/strong" : "test/cheap")
  }
})

test("a refused model is not used either when the router fails after it", async () => {
  const it = start({
    models: ["strong", "cheap", "dear"],
    router: { deny: ["test/dear", "test/strong"] },
    sessions: named("test/dear"),
    services: { decisions: failing },
  })
  await it.run(it.send("ses_2"))
  expect(current(it, "ses_2")).toBe("test/cheap")
})

test("a refused model gives way to the own model of the agent", async () => {
  const it = start({
    models: ["strong", "cheap", "dear"],
    router: { deny: ["test/dear"] },
    files: { general: "test/strong" },
    sessions: named("test/dear"),
  })
  await it.run(it.send("ses_2"))
  expect(current(it, "ses_2")).toBe("test/strong")
  expect(it.asks).toEqual([])
})

test("in log mode a model that a subagent call names is left alone, also a denied one", async () => {
  const it = start({ mode: "log", router: { deny: ["test/dear"] }, sessions: named("test/dear") })
  await it.run(it.send("ses_2"))
  expect(it.switched).toEqual([])
})

const resolve = (it: ReturnType<typeof start>, kind: string, name: string) =>
  it.run(
    Effect.suspend(() =>
      it.hooks["experimental.model.resolve"]!({
        sessionID: "ses_1",
        agent: "build",
        kind,
        model: Model.Ref.parse(name),
      }),
    ),
  )

test("a call without a session of its own cannot name a refused model", async () => {
  const world: World = {
    models: ["strong", "cheap", "dear"],
    router: { deny: ["test/dear"], allowed: ["test/cheap"] },
    sessions: { ses_1: { model: "test/own" } },
  }
  await expect(resolve(start(world), "generate", "test/dear")).rejects.toThrow("lean.router.deny")
  await expect(resolve(start(world), "generate", "test/strong")).rejects.toThrow("lean.router.allowed")
  await expect(resolve(start({ ...world, budget: { per_task: 0.01 } }), "generate", "test/cheap")).rejects.toThrow(
    "budget",
  )
  await resolve(start(world), "generate", "test/cheap")
  await resolve(start(world), "generate", "test/own#low")
  await resolve(start(world), "primary", "test/dear")
  await resolve(start({ ...world, mode: "log" }), "generate", "test/dear")
})

test("a session on a denied model generates nothing, unless a person or the agent chose that model", async () => {
  const world: World = { router: { deny: ["test/dear"] }, sessions: { ses_1: { model: "test/dear" } } }
  await expect(resolve(start(world), "generate", "test/dear")).rejects.toThrow("lean.router.deny")
  await resolve(start({ ...world, picked: { ses_1: "test/dear" } }), "generate", "test/dear")
  await resolve(start({ ...world, files: { build: "test/dear" } }), "generate", "test/dear")
})

test("a fork goes back to the session's own model like the original", async () => {
  const it = start({
    mode: "fixed",
    router: { fixed: { docs: "test/cheap" } },
    sessions: { ses_1: { model: "test/strong" }, ses_2: { model: "test/cheap", fork: { sessionID: "ses_1" } } },
  })
  await it.run(
    Effect.gen(function* () {
      yield* it.send("ses_1", "update the readme")
      yield* it.hooks.fork?.({ sessionID: "ses_2" }) ?? Effect.void
      yield* it.send("ses_2", "add a button")
    }),
  )
  expect(current(it, "ses_1")).toBe("test/cheap")
  expect(current(it, "ses_2")).toBe("test/strong")
})

test("without the limits the project budget counts what the log knows of all sessions", async () => {
  const sessions = () => Effect.succeed([{ costUsd: 30 }, { costUsd: 20 }] as never)
  const it = start({ services: { log: { ...LeanServices.INERT.log, sessions } } })
  await expect(it.run(it.send())).rejects.toThrow("The router stopped this message")
  expect(it.switched).toEqual([])
})

test("the result of a turn is learned although the log completes it a moment later", async () => {
  const learned: unknown[] = []
  const attempt = { id: "a1", task: 1, model: "test/strong" } as Attempt
  const state = { attempt }
  const it = start({
    services: {
      log: { ...LeanServices.INERT.log, attempts: () => Effect.sync(() => [state.attempt]) },
      scores: { ...LeanServices.INERT.scores, learn: (value: unknown) => Effect.sync(() => void learned.push(value)) },
    },
  })
  await it.run(
    Effect.gen(function* () {
      yield* Queue.offer(it.events, { type: "session.execution.succeeded", data: { sessionID: "ses_1" } })
      yield* TestClock.adjust("100 millis")
      expect(learned).toEqual([])
      state.attempt = { ...attempt, endedAt: 2, verdict: "PROVEN" }
      yield* TestClock.adjust("1 second")
    }),
  )
  expect(learned).toHaveLength(1)
})

/** A decision model that gives these weights; every other question gets 0. It keeps what was asked. */
const weighing = (given: Record<string, number>, asks: Ask[] = []) => ({
  decisions: {
    ask: (ask: Ask) =>
      Effect.sync(() => {
        asks.push(ask)
        const weights = new Map(ask.questions.map((item) => [item.value, given[item.value] ?? 0]))
        return {
          id: "dec_w",
          chosen: ask.rule.choose(weights),
          weights,
          inputHash: "hash",
          attempts: [],
          answeredBy: "test/decision",
          source: "decision" as const,
        }
      }),
    outcome: () => Effect.void,
  },
})

const routeOf = (it: ReturnType<typeof start>, id = "ses_1") => Effect.runPromise(it.services.router.current(id))

test("the risk and the kind are asked in the same request as the candidates", async () => {
  const asks: Ask[] = []
  const it = start({ services: weighing({ "test/cheap": 1 }, asks) })
  await it.run(it.send("ses_1", "add 2FA with TOTP codes"))
  expect(asks).toHaveLength(1)
  const values = asks[0]!.questions.map((item) => item.value)
  expect(values).toEqual(expect.arrayContaining(["test/cheap", "test/strong", "risk", "kind:fix", "kind:feature"]))
})

test("a risk the decision model sees sends the task to the strong model", async () => {
  const it = start({
    router: { allowed: ["test/cheap", "test/strong"] },
    services: { ...real, ...weighing({ "test/cheap": 1, risk: 0.9 }) },
  })
  await it.run(it.send("ses_1", "add 2FA with TOTP codes"))
  expect(it.switched).toEqual(["test/strong"])
  expect(await routeOf(it)).toMatchObject({ model: "test/strong", risk: "high", pickedBy: "risk" })
})

test("no or an unsure answer to the risk never lowers or raises what the patterns say", async () => {
  const unsure = start({ services: weighing({ "test/cheap": 1, risk: 0.5 }) })
  await unsure.run(unsure.send("ses_1", "add 2FA with TOTP codes"))
  expect(unsure.switched).toEqual(["test/cheap"])
  expect(await routeOf(unsure)).toMatchObject({ risk: "normal", taskKind: "feature" })
  const known = start({ mode: "fixed", services: weighing({ risk: 0 }) })
  await known.run(known.send("ses_1", "fix the login"))
  expect(await routeOf(known)).toMatchObject({ model: "test/strong", risk: "high" })
})

test("the kind the decision model sees is the kind of the task", async () => {
  const it = start({ services: weighing({ "test/cheap": 1, "kind:fix": 0.9, "kind:docs": 0.6 }) })
  await it.run(it.send("ses_1", "der Knopf tut nichts"))
  expect(await routeOf(it)).toMatchObject({ taskKind: "fix" })
})

const signIn = { providerID: "test", window: "rolling", used: 0, signIn: true } as const
const real = { choice: { shortlist: LeanChoice.shortlist, pick: LeanChoice.pick } }

/** "cheap" is the model of a subscription without a price; the strong one costs money. */
const subscribed = (options: World = {}, given: Record<string, number> = { "test/cheap": 1 }) =>
  start({
    unpriced: ["cheap"],
    router: { allowed: ["test/cheap", "test/strong"] },
    ...options,
    services: { ...real, ...weighing(given), ...options.services },
  })

test("a model of a sign-in without a price is used, at no real money", async () => {
  const it = subscribed({ windows: [signIn] })
  await it.run(it.send())
  expect(it.switched).toEqual(["test/cheap"])
})

test("a model without a price that comes with a key stays left out", async () => {
  const it = subscribed()
  await it.run(it.send())
  expect(it.switched).toEqual(["test/strong"])
})

const refusal = (retryAfterMs?: number) => ({
  type: "session.execution.failed",
  data: {
    sessionID: "ses_1",
    error: { type: "provider.rate-limit", message: "limit", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
  },
})

/** Two providers, so that a refusal of the subscription leaves the other one. */
const refuse = (it: ReturnType<typeof start>, event: ReturnType<typeof refusal>) =>
  Effect.gen(function* () {
    yield* Queue.offer(it.events, event)
    for (let step = 0; step < 100; step++) yield* Effect.yieldNow
  })

test("a subscription that refused is left out until the time it gave", async () => {
  const it = subscribed({ windows: [signIn], sessions: { ses_1: { model: "test/cheap" }, ses_2: {} } })
  await it.run(
    Effect.gen(function* () {
      yield* refuse(it, refusal(60_000))
      it.sessions.ses_2.model = undefined
      yield* it.send("ses_2")
      yield* TestClock.adjust("61 seconds")
      it.sessions.ses_2.model = undefined
      yield* it.send("ses_2")
    }),
  )
  expect(it.switched).toEqual(["test/strong", "test/cheap"])
})

test("a refusal without a time leaves the subscription out in its session only", async () => {
  const it = subscribed({ windows: [signIn], sessions: { ses_1: { model: "test/cheap" }, ses_2: {} } })
  await it.run(
    Effect.gen(function* () {
      yield* refuse(it, refusal())
      yield* TestClock.adjust("24 hours")
      yield* it.send("ses_1")
      yield* it.send("ses_2")
    }),
  )
  expect(it.switched).toEqual(["test/strong", "test/cheap"])
})

test("a strong subscription model that refused is not set again when no decision model answers", async () => {
  const it = subscribed({
    windows: [signIn],
    unpriced: ["strong"],
    sessions: { ses_1: { model: "test/strong" } },
    services: { decisions: silent },
  })
  await it.run(
    Effect.gen(function* () {
      yield* refuse(it, refusal(60_000))
      yield* it.send()
    }),
  )
  expect(it.switched).toEqual(["test/cheap"])
})

test("a used up project budget also stops a message with a model picked by hand or fixed by its agent", async () => {
  for (const options of [
    { picked: { ses_1: "test/strong" }, sessions: { ses_1: { model: "test/strong" } } },
    { files: { build: "test/strong" } },
    { agents: { build: "test/strong" } },
  ]) {
    const it = start({ ...options, services: { limits: spentAll } })
    await expect(it.run(it.send())).rejects.toThrow("The router stopped this message")
    expect(it.forms).toHaveLength(1)
  }
})

test("in log mode without the limits a used up budget stops nothing", async () => {
  const it = start({ mode: "log", picked: { ses_1: "test/strong" }, services: { limits: spentAll } })
  await it.run(it.send())
  expect(it.forms).toEqual([])
})

/** The limits with the router switched off. */
const off = (spent: number, options: World = {}) => {
  const it = world({ mode: "off", limits: true, ...options })
  const limits: Register = (lean) =>
    lean.provide("limits", { ...LeanServices.INERT.limits, project: () => Effect.succeed(spent) })
  return { ...it, run: <A>(body: Effect.Effect<A>) => run(budgeted(limits)(it.lean).pipe(Effect.andThen(body))) }
}

test("with the router off and the limits on a used up project budget stops the message", async () => {
  const stopped = off(50)
  await expect(stopped.run(stopped.send())).rejects.toThrow("stopped this message")
  expect(stopped.forms).toHaveLength(1)
  const left = off(1)
  await left.run(left.send())
  expect(left.forms).toEqual([])
  expect(left.switched).toEqual([])
})

test("moving to a cheap model is charged its own price of the cache, not the strong one's", async () => {
  const asks: Ask[] = []
  const it = start({
    models: ["strong", "cheap", "own"],
    writes: { strong: 6.25, cheap: 0.3 },
    talk: 90_000,
    budget: { per_task: 0.5 },
    sessions: { ses_1: { model: "test/own" } },
    router: { allowed: ["test/cheap", "test/strong"] },
    prices: { cheap: 0.01, strong: 5 },
    services: { ...real, ...weighing({ "test/cheap": 1 }, asks) },
  })
  await it.run(it.send())
  expect(it.switched).toEqual(["test/cheap"])
})

test("the route names the models left out for want of a price or a score, five at most", async () => {
  const names = ["strong", "a", "b", "c", "d", "e", "f", "g"]
  const it = start({
    models: names,
    unpriced: ["a"],
    services: {
      ...weighing({}),
      scores: { ...LeanServices.INERT.scores, missing: (models) => Effect.succeed(models) },
    },
  })
  await it.run(it.send())
  expect((await routeOf(it))?.leftOut).toBe(
    "test/a (no price), test/b (no score), test/c (no score), test/d (no score), test/e (no score), and 2 more",
  )
})
