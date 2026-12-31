import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { Deferred, Effect, Option, Ref, Stream } from "effect"
import { LeanFeatures } from "../src/features"
import type { Lean } from "../src/lean"
import { LeanLines } from "../src/lines"
import { LeanOrigin } from "../src/origin"
import { LeanPick } from "../src/pick"
import { LeanRuntime } from "../src/runtime"
import { LeanSecrets } from "../src/secrets"
import { INERT } from "../src/services"
import type { LeanSettings } from "../src/settings"
import { LeanSql } from "../src/sql"
import { LeanSqlite } from "../src/sqlite"

const host: Lean.Host = { allowances: () => Effect.succeed([]), changeFiles: () => Effect.succeed([]) }

const start = (value: unknown, features: readonly LeanFeatures.Entry[]) =>
  LeanRuntime.make({
    folders: { project: "/project", lean: "/project/.lean", data: "/data" },
    sources: Effect.succeed([{ scope: "user", value }]),
    write: () => Effect.void,
    features,
  })

describe("features", () => {
  test("each one has its own folder and a switch", () => {
    for (const feature of LeanFeatures.ALL)
      expect(existsSync(path.join(import.meta.dir, "../src", feature.folder, "index.ts"))).toBe(true)
    expect(new Set(LeanFeatures.ALL.map((feature) => feature.folder)).size).toBe(LeanFeatures.ALL.length)
  })

  test("a question starts before the router decides and its hint is added after", () => {
    const place = (folder: string) => LeanFeatures.ALL.findIndex((feature) => feature.folder === folder)
    expect(place("ask")).toBeGreaterThan(-1)
    expect(place("ask")).toBeLessThan(place("router/attach"))
    expect(place("router/attach")).toBeLessThan(place("ask/after"))
    for (const folder of ["ask", "ask/after"]) expect(LeanFeatures.ALL[place(folder)]!.switch).toBe("ask")
  })

  test("one that is off is not registered, and its service goes when it is switched off", () =>
    Effect.gen(function* () {
      const value = yield* Ref.make<unknown>({})
      const seen: string[] = []
      const stopped = yield* Deferred.make<void>()
      const example = (folder: string, name: LeanSettings.Feature): LeanFeatures.Entry => ({
        folder,
        switch: name,
        stage: "first",
        register: Effect.fnUntraced(function* (lean) {
          seen.push(folder)
          if (name !== "keys") return
          yield* lean.provide("keys", { clean: () => ({ CLEAN: "yes" }) })
          yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined))
        }),
      })
      const runtime = yield* LeanRuntime.make({
        folders: { project: "/project", lean: "/project/.lean", data: "/data" },
        sources: Ref.get(value).pipe(Effect.map((value) => [{ scope: "user" as const, value }])),
        write: () => Effect.void,
        features: [example("keys", "keys"), example("log", "log")],
      })
      yield* runtime.run("first", {} as never, host)
      expect(seen).toEqual([])
      expect(yield* runtime.environment("mcp", { KEY: "1" })).toEqual({ KEY: "1" })

      yield* Ref.set(value, { keys: { enabled: true } })
      yield* runtime.refresh
      while (!seen.length) yield* Effect.sleep("5 millis")
      expect(seen).toEqual(["keys"])
      expect(yield* runtime.environment("mcp", { KEY: "1" })).toEqual({ CLEAN: "yes" })

      yield* Ref.set(value, {})
      yield* runtime.refresh
      yield* Deferred.await(stopped)
      expect(yield* runtime.environment("mcp", { KEY: "1" })).toEqual({ KEY: "1" })
    }).pipe(Effect.scoped, Effect.runPromise))

  test("a feature that fails to start leaves the others running", () =>
    Effect.gen(function* () {
      const seen: string[] = []
      const runtime = yield* LeanRuntime.make({
        folders: { project: "/project", lean: "/project/.lean", data: "/data" },
        sources: Effect.succeed([{ scope: "user", value: { keys: { enabled: true }, log: { enabled: true } } }]),
        write: () => Effect.void,
        features: [
          { folder: "keys", switch: "keys", stage: "first", register: () => Effect.die("broken") },
          { folder: "log", switch: "log", stage: "first", register: () => Effect.sync(() => void seen.push("log")) },
        ],
      })
      yield* runtime.run("first", {} as never, host)
      expect(seen).toEqual(["log"])
    }).pipe(Effect.scoped, Effect.runPromise))

  for (const [name, register, why] of [
    ["is not there", () => Effect.void, "could not start"],
    ["could not start", () => Effect.die("broken"), "could not start"],
    [
      "breaks",
      (lean: Lean.Lean) =>
        lean.provide("keys", {
          clean: () => {
            throw new TypeError("value-of-a-key")
          },
        }),
      "failed (TypeError)",
    ],
  ] as const)
    test(`no program gets the keys when their removal is on and ${name}`, () =>
      Effect.gen(function* () {
        const features = [{ folder: "keys", switch: "keys", stage: "first", register } as const]
        const runtime = yield* start({ keys: { enabled: true } }, features)
        yield* runtime.run("first", {} as never, host)
        const errors = yield* Effect.forEach(
          ["terminal", "mcp", "check"] as const,
          (target) => runtime.environment(target, { KEY: "value-of-a-key" }).pipe(Effect.flip),
          { concurrency: "unbounded" },
        )
        expect(errors).toHaveLength(3)
        for (const error of errors) {
          expect(error.message).toContain(why)
          expect(error.message).toContain("lean.keys.enabled")
          expect(error.message).not.toContain("value-of-a-key")
        }
      }).pipe(Effect.scoped, Effect.runPromise))

  test("a feature gets the environment for its own commands without keys, and unchanged with the switch off", () =>
    Effect.gen(function* () {
      const seen: unknown[] = []
      const features = [
        {
          folder: "keys",
          switch: "keys",
          stage: "first",
          register: (lean: Lean.Lean) =>
            lean.provide("keys", { clean: (target, env) => ({ ...env, KEY: undefined, FOR: target }) }),
        },
        {
          folder: "checks",
          switch: "checks",
          stage: "first",
          register: (lean: Lean.Lean) =>
            lean.environment("check", { KEY: "1", PATH: "2" }).pipe(
              Effect.tap((env) => Effect.sync(() => seen.push(env))),
              Effect.orDie,
              Effect.forkScoped,
              Effect.asVoid,
            ),
        },
      ] as const
      for (const enabled of [true, false]) {
        const runtime = yield* start({ keys: { enabled }, checks: { mode: "report" } }, features)
        yield* runtime.run("first", {} as never, host)
        while (seen.length < (enabled ? 1 : 2)) yield* Effect.sleep("5 millis")
      }
      expect(seen).toEqual([
        { PATH: "2", FOR: "check" },
        { KEY: "1", PATH: "2" },
      ])
    }).pipe(Effect.scoped, Effect.runPromise))

  for (const mode of ["fixed", "off"] as const)
    test(`a model picked by hand is ${mode === "off" ? "not kept while the router is off" : "kept for the router, by session"}`, () =>
      Effect.gen(function* () {
        const given = yield* Deferred.make<Lean.Lean>()
        const stored = new Map<string, unknown>()
        const ctx = {
          storage: {
            get: (key: string) => Effect.sync(() => stored.get(key)),
            set: (key: string, value: unknown) => Effect.sync(() => void stored.set(key, value)),
            remove: (key: string) => Effect.sync(() => void stored.delete(key)),
          },
          event: { subscribe: () => Stream.make({ type: "session.deleted", data: { sessionID: "ses_old" } }) },
          rpc: { register: () => Effect.succeed({ events: { emit: () => Effect.void } }) },
          tool: { transform: () => Effect.void, reload: () => Effect.void },
        }
        stored.set("picked:ses_old", "a/model")
        const features = [
          {
            folder: "log",
            switch: "log",
            stage: "last",
            register: (lean: Lean.Lean) => Deferred.succeed(given, lean).pipe(Effect.asVoid),
          },
        ] as const
        const runtime = yield* start({ router: { mode }, log: { enabled: true } }, features)
        yield* runtime.run("last", ctx as never, host)
        const lean = yield* Deferred.await(given)
        yield* runtime.pick(
          "ses_1",
          LeanPick.headers({ providerID: "a", id: "model", variant: "high" })[LeanPick.HEADER]!,
        )
        expect(yield* lean.picked("ses_1")).toBe(mode === "off" ? undefined : "a/model#high")
        expect(stored.get("picked:ses_1")).toBe(mode === "off" ? undefined : "a/model#high")
        yield* runtime.pick("ses_2", "%zz")
        expect(yield* lean.picked("ses_2")).toBeUndefined()
        while (stored.has("picked:ses_old")) yield* Effect.sleep("5 millis")
      }).pipe(Effect.scoped, Effect.runPromise))

  test("only a mark of a prompt box makes a message a person's, once, and never in a session with a parent", () =>
    Effect.gen(function* () {
      const given = yield* Deferred.make<Lean.Lean>()
      const value = yield* Ref.make<unknown>({ log: { enabled: true } })
      const methods = yield* Deferred.make<{ typed: (input: unknown) => Effect.Effect<unknown> }>()
      const ctx = {
        storage: { get: () => Effect.undefined, set: () => Effect.void, remove: () => Effect.void },
        event: { subscribe: () => Stream.empty },
        rpc: {
          register: (_: unknown, handlers: { typed: (input: unknown) => Effect.Effect<unknown> }) =>
            Deferred.succeed(methods, handlers).pipe(Effect.as({ events: { emit: () => Effect.void } })),
        },
        session: {
          get: ({ sessionID }: { sessionID: string }) =>
            sessionID === "ses_gone"
              ? Effect.fail(new Error("not found"))
              : Effect.succeed({ id: sessionID, ...(sessionID === "ses_child" ? { parentID: "ses_1" } : {}) }),
        },
        tool: { transform: () => Effect.void, reload: () => Effect.void },
      }
      const register = (lean: Lean.Lean) => Deferred.succeed(given, lean).pipe(Effect.asVoid)
      const runtime = yield* LeanRuntime.make({
        folders: { project: "/project", lean: "/project/.lean", data: "/data" },
        sources: Ref.get(value).pipe(Effect.map((value) => [{ scope: "user" as const, value }])),
        write: () => Effect.void,
        features: [{ folder: "log", switch: "log", stage: "last", register }],
      })
      yield* runtime.run("last", ctx as never, host)
      const lean = yield* Deferred.await(given)
      const { typed } = yield* Deferred.await(methods)
      const mark = (sessionID: string, messageID: string, text = "fix it") => typed({ sessionID, messageID, text })
      const origin = (typed: string | undefined, parentID?: string) =>
        LeanOrigin.of({ type: "user", ...(typed === undefined ? {} : { typed }), ...(parentID ? { parentID } : {}) })

      // The same words from `vaxon run` or the API come without a mark.
      expect(origin(yield* lean.typed("ses_1", "msg_api"))).toBe("unknown")
      yield* mark("ses_1", "msg_1")
      expect(yield* lean.typed("ses_1", "msg_2")).toBeUndefined()
      expect(yield* lean.typed("ses_2", "msg_1")).toBeUndefined()
      const text = yield* lean.typed("ses_1", "msg_1")
      expect([text, origin(text)]).toEqual(["fix it", "person"])
      expect(yield* lean.typed("ses_1", "msg_1")).toBeUndefined()
      yield* mark("ses_1", "msg_1")
      expect(yield* lean.typed("ses_1", "msg_1")).toBeUndefined()

      yield* mark("ses_child", "msg_1")
      expect(yield* lean.typed("ses_child", "msg_1")).toBeUndefined()
      expect(origin("fix it", "ses_1")).toBe("subagent")
      yield* mark("ses_gone", "msg_1")
      expect(yield* lean.typed("ses_gone", "msg_1")).toBeUndefined()

      yield* mark("ses_1", "msg_secret", `use sk-${"a1".repeat(12)}`)
      expect(yield* lean.typed("ses_1", "msg_secret")).toBe(`use ${LeanSecrets.REMOVED}`)

      yield* mark("ses_1", "msg_before")
      yield* Ref.set(value, {})
      yield* runtime.refresh
      yield* mark("ses_1", "msg_off")
      expect(yield* lean.typed("ses_1", "msg_before")).toBeUndefined()
      yield* Ref.set(value, { log: { enabled: true } })
      yield* runtime.refresh
      for (const message of ["msg_before", "msg_off"]) expect(yield* lean.typed("ses_1", message)).toBeUndefined()
    }).pipe(Effect.scoped, Effect.runPromise))

  test("services of features that are off answer with nothing", () =>
    Effect.gen(function* () {
      expect(yield* INERT.log.lines("ses")).toEqual([])
      expect(yield* INERT.checks.last("ses")).toBeUndefined()
      expect(yield* INERT.decisions.ask({} as never)).toBeUndefined()
      expect(yield* INERT.router.escalate("ses", "note")).toBe(false)
      expect(yield* INERT.memory.propose({} as never)).toEqual({ result: "rejected", reason: "no_source" })
      expect(yield* Stream.runCollect(INERT.log.live)).toEqual([])
    }).pipe(Effect.runPromise))
})

test("a pick is named as in the settings and survives a header", () => {
  expect(LeanPick.name({ providerID: "a", id: "b", variant: "default" })).toBe("a/b")
  const model = { providerID: "a", id: "b/\u65e5\u672c c", variant: "high" }
  const header = LeanPick.headers(model)[LeanPick.HEADER]!
  expect(new Headers({ value: header }).get("value")).toBe(header)
  expect(Option.getOrUndefined(LeanPick.read(header))).toBe("a/b/\u65e5\u672c c#high")
  for (const value of ["%zz", "", "no-provider"]) expect(Option.isNone(LeanPick.read(value))).toBe(true)
})

test("without the mark of a prompt box no prompt counts as written by a person", () => {
  const user = (metadata?: Record<string, unknown>, parentID?: string) =>
    LeanOrigin.of({ type: "user", ...(metadata ? { metadata } : {}), ...(parentID ? { parentID } : {}) })
  const synthetic = (source: string) => LeanOrigin.of({ type: "synthetic", metadata: { source } })
  expect(user()).toBe("unknown")
  // Anyone who can call the API can write metadata, so it never makes a person.
  expect(user({ source: "person" })).toBe("unknown")
  expect(user(undefined, "ses_parent")).toBe("subagent")
  expect(user({ sessionOrigin: { sessionID: "ses_other" } })).toBe("other_session")
  expect(user(LeanOrigin.CHECKS)).toBe("checks")
  expect(["goal", "automation", "subagent", "shell", "codemode", "other"].map(synthetic)).toEqual([
    "goal",
    "automation",
    "background",
    "background",
    "background",
    "unknown",
  ])
})

describe("log lines", () => {
  const common = {
    v: 1,
    id: "t_1",
    seq: 1,
    session: "ses_1",
    task: 1,
    attempt: 1,
    agent: "build",
    name: "test",
    at: 1,
    status: "ok",
  }

  test("a whole line is read, a cut one is not", () => {
    const line = JSON.stringify({ ...common, kind: "tool", input: "bun test", exit: 0 })
    expect(Option.getOrUndefined(LeanLines.decode(line))).toMatchObject({ kind: "tool", exit: 0 })
    expect(Option.isNone(LeanLines.decode(line.slice(0, -5)))).toBe(true)
    expect(Option.isNone(LeanLines.decode(JSON.stringify({ ...common, kind: "other" })))).toBe(true)
  })

  test("a decision about a question names its point", () => {
    const decision = {
      ...common,
      kind: "decision",
      question: "q",
      questionSet: "s",
      inputHash: "h",
      options: [],
      attempts: [],
      answeredBy: "m",
      source: "decision",
      rule: "r",
      chosen: "none",
      outcome: { verdict: "open" },
    }
    const known = (point: string) => Option.isSome(LeanLines.decode(JSON.stringify({ ...decision, point })))
    expect(["route", "ask_route", "ask_read", "ask"].map(known)).toEqual([true, true, true, false])
  })

  test("the list of kinds holds every kind once", () => {
    expect(new Set(LeanLines.KINDS)).toEqual(
      new Set(LeanLines.Line.members.map((member) => member.fields.kind.literal)),
    )
  })
})

test("the tables can be created and the current facts be read", async () => {
  const db = await LeanSqlite.open(":memory:")
  for (const sql of [LeanSql.MEMORY, LeanSql.INDEX]) db.exec(sql)
  expect(db.all("select * from current_facts")).toEqual([])
  expect(db.all("select * from facts_search where facts_search match ?", '"word"')).toEqual([])
  db.close()
  const history = await LeanSqlite.open(":memory:")
  history.exec(LeanSql.HISTORY)
  history.close()
})

test("secrets are removed from text and recognised by name", () => {
  const key = `sk-${"a1".repeat(12)}`
  expect(LeanSecrets.redact(`curl -H "Authorization: Bearer ${"b2".repeat(10)}" ${key}`)).not.toMatch(/a1a1|b2b2/)
  expect(LeanSecrets.redact("the value is hunter2-hunter2", ["hunter2-hunter2"])).toBe(
    `the value is ${LeanSecrets.REMOVED}`,
  )
  expect(LeanSecrets.redact("bun run test src/token.ts")).toBe("bun run test src/token.ts")
  expect(LeanSecrets.isSecretName("OPENAI_API_KEY")).toBe(true)
  expect(LeanSecrets.isSecretName("KEYBOARD")).toBe(false)
})
