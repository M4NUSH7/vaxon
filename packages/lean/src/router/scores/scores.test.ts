import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect, Logger } from "effect"
import { LeanFeatures } from "../../features"
import type { Lean } from "../../lean"
import { LeanRuntime } from "../../runtime"
import type { Scores } from "../../services"

const folders: string[] = []
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true, maxRetries: 50 })
})

async function folder(table?: unknown) {
  const data = await mkdtemp(path.join(os.tmpdir(), "lean-scores-"))
  folders.push(data)
  if (table !== undefined)
    await Bun.write(path.join(data, "scores.jsonc"), typeof table === "string" ? table : JSON.stringify(table))
  return data
}

const host: Lean.Host = { allowances: () => Effect.succeed([]), changeFiles: () => Effect.succeed([]) }

/** Starts the feature the way the tool does and hands its service to the test, with what was logged. */
function using<A>(data: string, body: (scores: Scores, logged: string[]) => Effect.Effect<A>, mode = "log") {
  const logged: string[] = []
  return Effect.gen(function* () {
    let lean: Lean.Lean | undefined
    const runtime = yield* LeanRuntime.make({
      folders: { project: "/project", lean: "/project/.lean", data },
      sources: Effect.succeed([{ scope: "user", value: { router: { mode }, log: { enabled: true } } }]),
      write: () => Effect.void,
      features: [
        // Under the first stage, which needs nothing of a running tool.
        ...LeanFeatures.ALL.filter((feature) => feature.folder === "router/scores").map(
          (feature) => ({ ...feature, stage: "first" as const }),
        ),
        // Sees the services as another feature does.
        { folder: "probe", switch: "log", stage: "first", register: (given) => Effect.sync(() => void (lean = given)) },
      ],
    })
    yield* runtime.run("first", {} as never, host)
    return yield* body(lean!.services.scores, logged)
  }).pipe(
    Effect.scoped,
    Effect.provide(Logger.layer([Logger.make((entry) => void logged.push(String(entry.message)))])),
    Effect.runPromise,
  )
}

const entry = (model: string, value: number, more: Record<string, unknown> = {}) => ({
  model,
  value,
  source: "example leaderboard",
  date: "2026-05-01",
  version: "1",
  ...more,
})

let attempts = 0
const attempt = (more: Partial<Parameters<Scores["learn"]>[0]> = {}): Parameters<Scores["learn"]>[0] => ({
  id: `att_${++attempts}`,
  session: "ses_1",
  task: 1,
  attempt: 1,
  agent: "build",
  taskKind: "fix",
  risk: "normal",
  model: "test/cheap",
  pickedBy: "router",
  startedAt: Date.UTC(2026, 5, 1),
  endedAt: Date.UTC(2026, 5, 2),
  verdict: "PROVEN",
  features: [],
  hasCheck: true,
  ...more,
})
const failed = { verdict: "UNPROVEN", failure: "model" } as const

const learn = (scores: Scores, count: number, more: Parameters<typeof attempt>[0] = {}) =>
  Effect.forEach(Array.from({ length: count }), () => scores.learn(attempt(more)), { discard: true })

describe("scores filled by hand", () => {
  test("a score comes with its source, date and version, for exactly the model and effort it names", async () => {
    const data = await folder(`{
      // my own notes
      "scores": [${JSON.stringify(entry("test/cheap#low", 0.4))}, ${JSON.stringify(entry("test/strong", 0.9))},],
    }`)
    await using(data, (scores) =>
      Effect.gen(function* () {
        expect(yield* scores.get("test/cheap#low", "fix")).toEqual(entry("test/cheap#low", 0.4))
        expect(yield* scores.get("test/cheap", "fix")).toBeUndefined()
        expect(yield* scores.get("test/cheap#high", "fix")).toBeUndefined()
        expect(yield* scores.get("test/strong#high", "fix")).toBeUndefined()
        expect(
          yield* scores.missing(["test/cheap#low", "test/cheap#high", "test/strong", "test/unknown"]),
        ).toEqual(["test/cheap#high", "test/unknown"])
      }),
    )
  })

  test("without a file no model has a score", async () => {
    const data = await folder()
    await using(data, (scores, logged) =>
      Effect.gen(function* () {
        expect(yield* scores.get("test/cheap", "fix")).toBeUndefined()
        expect(yield* scores.missing(["test/cheap", "test/strong"])).toEqual(["test/cheap", "test/strong"])
        expect(logged).toEqual([])
      }),
    )
  })

  test("an entry without a source, date or version or with a wrong value is not used, and is named once", async () => {
    const data = await folder({
      scores: [
        entry("test/no-source", 0.5, { source: undefined }),
        entry("test/blank-source", 0.5, { source: " " }),
        entry("test/no-date", 0.5, { date: undefined }),
        entry("test/no-version", 0.5, { version: undefined }),
        entry("test/too-high", 75),
        entry("test/misspelt", 0.5, { knd: "fix" }),
        entry("test/good", 0.5),
      ],
    })
    await using(data, (scores, logged) =>
      Effect.gen(function* () {
        const names = ["no-source", "blank-source", "no-date", "no-version", "too-high", "misspelt", "good"]
        expect(yield* scores.missing(names.map((name) => `test/${name}`))).toEqual(
          names.slice(0, -1).map((name) => `test/${name}`),
        )
        expect(logged.length).toBe(6)
        expect(logged[0]).toContain("score 1 is not used")
        expect(logged[0]).toContain("source")
      }),
    )
  })

  test("a file that is not valid JSON gives no score and says so", async () => {
    const data = await folder(`{ "scores": [ `)
    await using(data, (scores, logged) =>
      Effect.gen(function* () {
        expect(yield* scores.get("test/cheap", "fix")).toBeUndefined()
        expect(logged.join()).toContain("not valid JSON")
      }),
    )
  })

  test("a changed file counts at once", async () => {
    const data = await folder({ scores: [entry("test/cheap", 0.4)] })
    await using(data, (scores) =>
      Effect.gen(function* () {
        expect((yield* scores.get("test/cheap", "fix"))?.value).toBe(0.4)
        yield* Effect.promise(() =>
          Bun.write(path.join(data, "scores.jsonc"), JSON.stringify({ scores: [entry("test/cheap", 0.6)] })),
        )
        expect((yield* scores.get("test/cheap", "fix"))?.value).toBe(0.6)
      }),
    )
  })

  test("scores of another version or source are never set beside the newest ones", async () => {
    const data = await folder({
      scores: [
        entry("test/old", 0.9),
        entry("test/both", 0.8),
        entry("test/both", 0.3, { version: "2", date: "2026-06-01" }),
        entry("test/new", 0.5, { version: "2", date: "2026-04-01" }),
        entry("test/elsewhere", 0.7, { source: "other table", version: "2" }),
      ],
    })
    await using(data, (scores) =>
      Effect.gen(function* () {
        expect((yield* scores.get("test/both", "fix"))?.value).toBe(0.3)
        expect((yield* scores.get("test/new", "fix"))?.value).toBe(0.5)
        expect(yield* scores.missing(["test/old", "test/both", "test/new", "test/elsewhere"])).toEqual([
          "test/old",
          "test/elsewhere",
        ])
      }),
    )
  })

  test("a score for one kind of task counts for that kind only and goes before the general one", async () => {
    const data = await folder({
      scores: [
        entry("test/cheap", 0.4),
        entry("test/cheap", 0.7, { kind: "docs" }),
        entry("test/writer", 0.6, { kind: "docs" }),
      ],
    })
    await using(data, (scores) =>
      Effect.gen(function* () {
        expect((yield* scores.get("test/cheap", "docs"))?.value).toBe(0.7)
        expect((yield* scores.get("test/cheap", "fix"))?.value).toBe(0.4)
        expect((yield* scores.get("test/writer", "docs"))?.value).toBe(0.6)
        expect(yield* scores.get("test/writer", "fix")).toBeUndefined()
        expect(yield* scores.missing(["test/writer"])).toEqual([])
      }),
    )
  })
})

describe("own results", () => {
  test("take over from the public score as runs build up", async () => {
    const data = await folder({ scores: [entry("test/cheap", 0.8)] })
    await using(data, (scores) =>
      Effect.gen(function* () {
        yield* learn(scores, 10, failed)
        expect(yield* scores.get("test/cheap", "fix")).toEqual({
          model: "test/cheap",
          value: 0.4,
          source: "example leaderboard + own results (10 runs)",
          date: "2026-06-02",
          version: "1",
        })
        yield* learn(scores, 30, failed)
        expect((yield* scores.get("test/cheap", "fix"))?.value).toBeCloseTo(0.16)
      }),
    )
  })

  test("only a run with a check that passed, or failed because of the model, counts", async () => {
    const data = await folder({ scores: [entry("test/cheap", 0.5)] })
    await using(data, (scores) =>
      Effect.gen(function* () {
        for (const failure of ["tool", "timeout", "limit", "provider", "setup", "interrupted"] as const)
          yield* scores.learn(attempt({ verdict: "UNPROVEN", failure }))
        yield* scores.learn(attempt({ verdict: "UNPROVEN" }))
        yield* scores.learn(attempt({ hasCheck: false }))
        yield* scores.learn(attempt({ ...failed, hasCheck: false }))
        yield* scores.learn(attempt({ endedAt: undefined }))
        expect(yield* scores.get("test/cheap", "fix")).toEqual(entry("test/cheap", 0.5))
        yield* scores.learn(attempt({ verdict: "CHECKED" }))
        expect((yield* scores.get("test/cheap", "fix"))?.source).toBe("example leaderboard + own results (1 runs)")
      }),
    )
  })

  test("the last values of an attempt count, and each session has its own attempts", async () => {
    const data = await folder({ scores: [entry("test/cheap", 0.5)] })
    await using(data, (scores) =>
      Effect.gen(function* () {
        const one = attempt()
        yield* scores.learn(one)
        yield* scores.learn({ ...one, ...failed })
        expect((yield* scores.get("test/cheap", "fix"))?.value).toBeCloseTo(5 / 11)
        yield* scores.learn({ ...one, session: "ses_2" })
        expect((yield* scores.get("test/cheap", "fix"))?.value).toBeCloseTo(6 / 12)
      }),
    )
  })

  test("are kept per effort and kind of task", async () => {
    const data = await folder()
    await using(data, (scores) =>
      Effect.gen(function* () {
        yield* learn(scores, 10, { model: "test/cheap", effort: "low" })
        yield* learn(scores, 10, { ...failed, model: "test/cheap#high" })
        expect((yield* scores.get("test/cheap#low", "fix"))?.value).toBe(1)
        expect((yield* scores.get("test/cheap#high", "fix"))?.value).toBe(0)
        expect(yield* scores.get("test/cheap", "fix")).toBeUndefined()
        expect(yield* scores.get("test/cheap#low", "docs")).toBeUndefined()
      }),
    )
  })

  test("stand alone only from ten runs on, and are there for the next project", async () => {
    const data = await folder()
    await using(data, (scores) =>
      Effect.gen(function* () {
        yield* learn(scores, 9)
        expect(yield* scores.get("test/cheap", "fix")).toBeUndefined()
        expect(yield* scores.missing(["test/cheap"])).toEqual(["test/cheap"])
        yield* learn(scores, 1, failed)
      }),
    )
    await using(data, (scores) =>
      Effect.gen(function* () {
        expect(yield* scores.get("test/cheap", "fix")).toEqual({
          model: "test/cheap",
          value: 0.9,
          source: "own results (10 runs)",
          date: "2026-06-02",
          version: "own results",
        })
        expect(yield* scores.missing(["test/cheap"])).toEqual([])
      }),
    )
  })

  test("a history that cannot be opened leaves the public score and stops nothing", async () => {
    const data = await folder({ scores: [entry("test/cheap", 0.5)] })
    await Bun.write(path.join(data, "lean.db"), "this is not a database, ".repeat(100))
    await using(data, (scores, logged) =>
      Effect.gen(function* () {
        yield* scores.learn(attempt())
        expect(yield* scores.get("test/cheap", "fix")).toEqual(entry("test/cheap", 0.5))
        expect(logged).toContain("a result could not be kept")
        expect(logged).toContain("own results cannot be read")
      }),
    )
  })
})

test("with the router off nothing is registered, read or written", async () => {
  const data = await folder({ scores: [entry("test/cheap", 0.5)] })
  await using(
    data,
    (scores) =>
      Effect.gen(function* () {
        yield* learn(scores, 10)
        expect(yield* scores.get("test/cheap", "fix")).toBeUndefined()
      }),
    "off",
  )
  expect(await readdir(data)).toEqual(["scores.jsonc"])
})
