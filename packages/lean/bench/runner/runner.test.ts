import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync, renameSync } from "node:fs"
import { mkdir, readdir, rm } from "node:fs/promises"
import path from "node:path"
import { LeanFeatures } from "../../src/features"
import { LeanLines } from "../../src/lines"
import { LeanSettings } from "../../src/settings"
import { LeanBenchArms } from "./arms"
import type { Task } from "./index"
import { LeanBenchOrder } from "./order"
import { LeanBenchRecords } from "./records"
import { LeanBenchReport } from "./report"
import { LeanBenchRun } from "./run"
import { LeanBenchTool } from "./tool"

const folders: string[] = []
afterEach(async () => {
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 })
})
const folder = async () => {
  const made = await LeanBenchTool.folder()
  folders.push(made)
  return made
}

const setup: LeanBenchArms.Setup = {
  strong: "test/strong#high",
  cheap: "test/cheap",
  decisions: ["test/judge"],
  providers: { test: { settings: { baseURL: "http://127.0.0.1:1/v1" } } },
}
const task = (id: string, files: Record<string, string> = {}): Task => ({
  id,
  files,
  prompts: ["Do it"],
  check: "exit 0",
  timeoutMs: 60_000,
})

const result = (request: LeanBenchRun.Request, costUsd = 0, passed = true) => ({
  task: request.task.id,
  setup: request.arm,
  run: request.run,
  passed,
  costUsd,
  listUsd: costUsd,
  tokens: 10,
  byType: { input: 7, cacheRead: 1, cacheWrite: 0, output: 2, reasoning: 0 },
  tookMs: 5,
})

const decision = (id: string, inputHash: string, chosen: string, source: LeanLines.Source = "decision") =>
  ({
    v: 1,
    id,
    seq: 1,
    session: "ses_old",
    task: 1,
    attempt: 1,
    agent: "build",
    kind: "decision",
    name: "route",
    at: 1,
    status: "ok",
    point: "route",
    question: "Which?",
    questionSet: "1",
    inputHash,
    options: [],
    attempts: [],
    answeredBy: "test/judge",
    source,
    rule: "lowest",
    chosen,
    outcome: { verdict: "open" },
  }) satisfies LeanLines.Of<"decision">

const call = (id: string, session: string, costUsd: number) =>
  ({
    v: 1,
    id,
    seq: 1,
    session,
    task: 1,
    attempt: 1,
    agent: "build",
    kind: "model",
    name: "work",
    at: 1,
    status: "ok",
    purpose: "work",
    model: "test/strong",
    tokens: { input: 100, cacheRead: 20, cacheWrite: 3, output: 4, reasoning: 5 },
    costUsd,
    listUsd: 2,
  }) satisfies LeanLines.Of<"model">

describe("order", () => {
  const tasks = [task("a"), task("b"), task("c")]
  const names = (seed: number) =>
    LeanBenchOrder.order(tasks, LeanBenchArms.ARMS, 2, seed).map((job) => `${job.task.id} ${job.arm} ${job.run}`)

  test("every task runs in every arm as often as asked", () => {
    expect(new Set(names(1)).size).toBe(30)
    expect(names(1)).toHaveLength(30)
  })

  test("the seed fixes a mixed order", () => {
    expect(names(1)).toEqual(names(1))
    expect(names(2)).not.toEqual(names(1))
    const arms = names(1).map((name) => name.split(" ")[1])
    expect(arms).not.toEqual([...arms].sort())
  })
})

describe("arms", () => {
  const on = (arm: LeanBenchArms.Arm) => {
    const resolved = LeanSettings.resolve([{ scope: "user", value: LeanBenchArms.settings(arm, setup).lean }])
    expect(resolved.problems).toEqual([])
    const switches = LeanSettings.enabled(resolved.settings)
    return { settings: resolved.settings, switches: LeanSettings.FEATURES.filter((name) => switches[name]) }
  }
  const all = [...LeanSettings.FEATURES].filter((name) => name !== "router" && name !== "observability")

  test("with the switch off nothing is registered", () => {
    const switches = LeanSettings.enabled(LeanSettings.resolve([{ scope: "user", value: {} }]).settings)
    expect(LeanSettings.FEATURES.filter((name) => switches[name])).toEqual([])
    expect(LeanFeatures.ALL.filter((entry) => entry.folder.startsWith("bench"))).toEqual([])
  })

  test("A and B are stock with only the log, on the strong and the cheap model", () => {
    expect(on("A").switches).toEqual(["log"])
    expect(on("B").switches).toEqual(["log"])
    expect(LeanBenchArms.settings("A", setup).model).toBe(setup.strong)
    expect(LeanBenchArms.settings("B", setup).model).toBe(setup.cheap)
  })

  test("C has our features on the strong model and no router", () => {
    expect(on("C").switches).toEqual(all)
    expect(LeanBenchArms.settings("C", setup).model).toBe(setup.strong)
  })

  test("D starts cheap for every kind of task and hands over to the strong model", () => {
    const { settings } = on("D")
    expect(LeanBenchArms.settings("D", setup).model).toBe(setup.cheap)
    expect(settings.router).toMatchObject({ mode: "fixed", strong: setup.strong })
    expect(settings.router.fixed).toEqual(
      Object.fromEntries(LeanLines.TaskKind.literals.map((kind) => [kind, setup.cheap])),
    )
    expect(settings.checks.mode).toBe("return")
  })

  test("E lets the router decide between both models and replays its answers", () => {
    const { settings } = on("E")
    expect(settings.router).toMatchObject({ mode: "auto", allowed: [setup.cheap, setup.strong] })
    expect(settings.decision).toMatchObject({ chain: ["test/judge"], replay: true })
  })

  test("everything besides the model and the features is the same in all arms", () => {
    const rest = LeanBenchArms.ARMS.map((arm) => {
      const { model: _, lean: __, ...same } = LeanBenchArms.settings(arm, setup)
      return same
    })
    for (const item of rest) expect(item).toEqual(rest[0]!)
    expect(rest[0]!.permissions).toContainEqual({ action: "classify", resource: "*", effect: "deny" })
  })

  test("a provider is paid unless all its addresses are on this PC", () => {
    const local = (baseURL: string) =>
      LeanBenchArms.paid({ ...setup, providers: { test: { settings: { baseURL } } } }).length === 0
    expect(local("http://localhost:4/v1")).toBe(true)
    expect(local("http://[::1]:4/v1")).toBe(true)
    expect(local("https://api.invalid/v1")).toBe(false)
    expect(local("http://127.invalid/v1")).toBe(false)
    expect(LeanBenchArms.paid({ ...setup, providers: { test: {} } })).toEqual(["test"])
    expect(LeanBenchArms.paid({ ...setup, strong: "other/model" })).toEqual(["other"])
    expect(LeanBenchArms.paid({ ...setup, features: { router: { allowed: ["extra/model"] } } })).toContain("extra")
    const model = { settings: { baseURL: "https://api.invalid/v1" } }
    const mixed = { test: { settings: { baseURL: "http://127.0.0.1:1/v1" }, models: { strong: model } } }
    expect(LeanBenchArms.paid({ ...setup, providers: mixed })).toEqual(["test"])
  })

  test("a task may name its checks and nothing else in a settings file", () => {
    const own = (text: string) => LeanBenchArms.refused(task("t", { "vaxon.jsonc": text }))
    expect(own('{ // mine\n "lean": { "checks": { "quick": ["exit 0"] } } }')).toEqual([])
    expect(own('{ "lean": { "checks": { "mode": "return" } } }')).toHaveLength(1)
    expect(own('{ "model": "test/strong" }')).toHaveLength(1)
    expect(own("not settings")).toHaveLength(1)
    expect(LeanBenchArms.refused(task("t", { ".vaxon/vaxon.json": '{ "warming": true }' }))).toHaveLength(1)
  })
})

describe("bench", () => {
  const input = async (more: Partial<LeanBenchRun.Input> = {}) => ({
    tasks: [task("a"), task("b")],
    setup,
    out: path.join(await folder(), "out"),
    runs: 1,
    seed: 7,
    ...more,
  })
  const never = async (): Promise<LeanBenchRun.Done> => {
    throw new Error("A run was started")
  }

  test("a paid provider is not started without a spending limit", async () => {
    const paid = { ...setup, providers: { test: { settings: { baseURL: "https://api.invalid/v1" } } } }
    const given = await input({ setup: paid })
    await expect(LeanBenchRun.bench(given, never)).rejects.toThrow("a spending limit is needed")
    for (const limitUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      await expect(LeanBenchRun.bench({ ...given, limitUsd }, never)).rejects.toThrow("above 0")
    expect(existsSync(given.out)).toBe(false)
  })

  test("a paid provider with a limit runs, with the network open", async () => {
    const paid = { ...setup, providers: { test: { settings: { baseURL: "https://api.invalid/v1" } } } }
    const seen: boolean[] = []
    await LeanBenchRun.bench(await input({ setup: paid, limitUsd: 1, max: 1 }), async (request) => {
      seen.push(request.offline)
      return { result: result(request), lines: [] }
    })
    expect(seen).toEqual([false])
  })

  const away = { settings: { baseURL: "https://api.invalid/v1" } }

  test("a paid model that is defined without a price is refused before the start", async () => {
    const models = { strong: { cost: { input: 1, output: 1 } }, cheap: {}, judge: { cost: [] } }
    const given = await input({ setup: { ...setup, providers: { test: { ...away, models } } }, limitUsd: 1, max: 1 })
    await expect(LeanBenchRun.bench(given, never)).rejects.toThrow(
      "Not started: test/cheap, test/judge has no known price, so the spending limit cannot be kept",
    )
    expect(existsSync(given.out)).toBe(false)
  })

  test("a model on this PC needs no price", async () => {
    const providers = { test: { settings: { baseURL: "http://127.0.0.1:1/v1" }, models: { strong: {}, cheap: {} } } }
    const given = await input({ setup: { ...setup, providers }, arms: ["A"], limitUsd: 1 })
    const report = await LeanBenchRun.bench(given, async (request) => ({ result: result(request), lines: [] }))
    expect(report.results).toHaveLength(2)
    expect(report).not.toHaveProperty("stopped")
  })

  test("a paid answer without a price ends the benchmark after that run", async () => {
    const given = await input({ setup: { ...setup, providers: { test: away } }, arms: ["A"], limitUsd: 1 })
    const report = await LeanBenchRun.bench(given, async (request) => ({ result: result(request), lines: [] }))
    expect(report.results).toHaveLength(1)
    expect(report).toMatchObject({
      skipped: 1,
      stopped: "Stopped: test/strong has no known price, so the spending limit cannot be kept",
    })
    expect((await Bun.file(path.join(given.out, "results.jsonl")).text()).trim().split("\n")).toHaveLength(1)
  })

  test("a paid run with only a normal price, or without tokens, does not end the benchmark", async () => {
    for (const more of [{ listUsd: 0.1 }, { tokens: 0 }]) {
      const given = await input({ setup: { ...setup, providers: { test: away } }, arms: ["A"], limitUsd: 1 })
      const report = await LeanBenchRun.bench(given, async (request) => ({
        result: { ...result(request), ...more },
        lines: [],
      }))
      expect(report.results).toHaveLength(2)
      expect(report).not.toHaveProperty("stopped")
    }
  })

  test("a run with a priced and an unpriced paid model stops and names the unpriced one", async () => {
    const providers = { test: away, near: { settings: { baseURL: "http://127.0.0.1:1/v1" } } }
    const given = await input({ setup: { ...setup, providers }, arms: ["A"], limitUsd: 1 })
    const report = await LeanBenchRun.bench(given, async (request) => ({
      result: result(request, 0.1),
      lines: [],
      models: ["test/strong", "test/cheap", "near/cheap"],
      unpriced: ["test/cheap", "near/cheap"],
    }))
    expect(report.results).toHaveLength(1)
    expect(report.stopped).toBe("Stopped: test/cheap has no known price, so the spending limit cannot be kept")
  })

  test("a free run on this PC does not end the benchmark, also when its arm names a paid model", async () => {
    const providers = { test: away, near: { settings: { baseURL: "http://127.0.0.1:1/v1" } } }
    const given = await input({ setup: { ...setup, cheap: "near/cheap", providers }, arms: ["A", "B"], limitUsd: 1 })
    const report = await LeanBenchRun.bench(given, async (request) => ({
      result: result(request),
      lines: [],
      models: ["near/cheap"],
    }))
    expect(report.results).toHaveLength(4)
    expect(report).not.toHaveProperty("stopped")
  })

  test("no run is started that would likely pass the limit", async () => {
    const left: (number | undefined)[] = []
    const report = await LeanBenchRun.bench(await input({ limitUsd: 2.5 }), async (request) => {
      left.push(request.leftUsd)
      return { result: result(request, 1), lines: [] }
    })
    expect(left).toEqual([2.5, 1.5])
    expect(report.skipped).toBe(8)
  })

  test("a price check takes the first runs of the same order", async () => {
    const seen = async (max?: number) => {
      const report = await LeanBenchRun.bench(await input(max ? { max } : {}), async (request) => ({
        result: result(request),
        lines: [],
      }))
      return report.results.map((item) => `${item.task} ${item.setup}`)
    }
    expect(await seen(3)).toEqual((await seen()).slice(0, 3))
  })

  test("stored answers reach every later run that replays, the first answer for each input", async () => {
    const given = await input({ arms: ["A", "E"], runs: 2 })
    const seen: { arm: string; chosen: string[] }[] = []
    const answers = { count: 0 }
    await LeanBenchRun.bench(given, async (request) => {
      seen.push({ arm: request.arm, chosen: request.replay.map((line) => (line as LeanLines.Of<"decision">).chosen) })
      if (request.arm !== "E") return { result: result(request), lines: [] }
      const id = String(++answers.count)
      return { result: result(request), lines: [decision(id, "hash", `model-${id}`)] }
    })
    const replaying = seen.filter((item) => item.arm === "E")
    expect(replaying[0]!.chosen).toEqual([])
    expect(replaying.slice(1).map((item) => item.chosen)).toEqual([["model-1"], ["model-1"], ["model-1"]])
    expect(seen.filter((item) => item.arm === "A").every((item) => !item.chosen.length)).toBe(true)

    const again = await input({ arms: ["E"], max: 1, decisions: path.join(given.out, "decisions.jsonl") })
    const first: number[] = []
    await LeanBenchRun.bench(again, async (request) => {
      first.push(request.replay.length)
      return { result: result(request), lines: [] }
    })
    expect(first).toEqual([1])
  })

  test("a folder with results of another setup or other tasks is not written again", async () => {
    const given = await input({ max: 1 })
    await LeanBenchRun.bench(given, async (request) => ({ result: result(request), lines: [] }))
    const other = [{ setup: { ...setup, cheap: "test/other" } }, { tasks: [task("a", { "more.txt": "" }), task("b")] }]
    for (const more of other)
      await expect(LeanBenchRun.bench({ ...given, ...more }, never)).rejects.toThrow("already holds results")
    await rm(path.join(given.out, "bench.json"))
    await expect(LeanBenchRun.bench(given, never)).rejects.toThrow("already holds results")
  })

  const named = (item: { task: string; setup: string; run: number }) => `${item.task} ${item.setup} ${item.run}`

  test("a run that breaks stops the benchmark with a reason and the summary of the runs before it", async () => {
    const seen = { count: 0 }
    const report = await LeanBenchRun.bench(await input({ arms: ["A"], runs: 2 }), async (request) => {
      if (++seen.count === 2) throw new Error("GET /api/session: 500 broken")
      return { result: result(request, 1), lines: [] }
    })
    expect(seen.count).toBe(2)
    expect(report.results).toHaveLength(1)
    expect(report.summary).toMatchObject([{ setup: "A", runs: 1, costUsd: 1 }])
    expect(report.skipped).toBe(3)
    expect(report.stopped).toMatch(/^Stopped: run [12] of [ab] in arm A broke: GET \/api\/session: 500 broken$/)
  })

  test("the same folder goes on with the runs that are not recorded, their answers and their cost", async () => {
    const given = await input({ arms: ["E"], runs: 2, limitUsd: 10 })
    const seen: { job: string; left?: number; replay: number }[] = []
    const execute = (broken: number) => async (request: LeanBenchRun.Request) => {
      const job = named({ task: request.task.id, setup: request.arm, run: request.run })
      seen.push({ job, left: request.leftUsd, replay: request.replay.length })
      if (seen.length === broken) throw new Error("slow start")
      return { result: result(request, 1), lines: [decision(job, "hash", "x")] }
    }
    await LeanBenchRun.bench(given, execute(2))
    const report = await LeanBenchRun.bench(given, execute(0))
    expect(seen).toHaveLength(5)
    expect(seen[2]).toEqual({ job: seen[1]!.job, left: 9, replay: 1 })
    expect(new Set(report.results.map(named)).size).toBe(4)
    expect(report).toMatchObject({ skipped: 0, summary: [{ runs: 4, costUsd: 4 }] })
    expect(report).not.toHaveProperty("stopped")
    expect((await Bun.file(path.join(given.out, "results.jsonl")).text()).trim().split("\n")).toHaveLength(4)
    expect((await LeanBenchRun.bench(given, never)).results).toHaveLength(4)
  })

  test("the runs already recorded count against the spending limit", async () => {
    const given = await input({ arms: ["A"], runs: 2, max: 2, limitUsd: 2.5 })
    await LeanBenchRun.bench(given, async (request) => ({ result: result(request, 1), lines: [] }))
    const report = await LeanBenchRun.bench({ ...given, max: undefined }, never)
    expect(report).toMatchObject({ skipped: 2, summary: [{ runs: 2 }] })
  })

  test("cost per solved task counts the failed attempts", () => {
    const runs = [1, 2, 3].map((run) => ({
      task: "a",
      setup: "A",
      run,
      passed: run === 1,
      costUsd: run,
      listUsd: 2 * run,
      tokens: 10,
      byType: { input: 7, cacheRead: 1, cacheWrite: 0, output: 2, reasoning: 0 },
      tookMs: run * 10,
    }))
    const [summary] = LeanBenchReport.summarize(runs)
    expect(summary).toMatchObject({ solved: 1, costUsd: 6, costPerSolvedUsd: 6, listPerSolvedUsd: 12, meanTookMs: 20 })
    expect(summary!.passRate).toBeCloseTo(1 / 3)
    expect(summary!.tokens).toEqual({ input: 21, cacheRead: 3, cacheWrite: 0, output: 6, reasoning: 0 })
    expect(LeanBenchReport.summarize([{ ...runs[1]! }])[0]).not.toHaveProperty("costPerSolvedUsd")
  })
})

describe("records", () => {
  test("the last line of an action counts and a cut line is left out", async () => {
    const project = await folder()
    await LeanBenchRecords.seed(project, [decision("1", "a", "first"), decision("1", "a", "second")])
    await Bun.write(path.join(project, ".lean/sessions/later.jsonl"), '{"v":1,"id":')
    expect(await LeanBenchRecords.read(project)).toMatchObject([{ id: "1", chosen: "second" }])
  })

  test("replayed and rule answers are not stored as answers of a model", () => {
    const lines = [decision("1", "a", "x", "replay"), decision("2", "b", "x", "rule"), decision("3", "c", "x")]
    expect([...LeanBenchRecords.remember(new Map(), lines).keys()]).toEqual(["c"])
  })

  const session = {
    id: "ses_new",
    cost: 0.5,
    tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
  }

  test("without a log the sessions say what a run cost", () => {
    expect(LeanBenchRecords.measure([session as LeanBenchRecords.Listed], [])).toMatchObject({
      costUsd: 0.5,
      listUsd: 0.5,
      tokens: 15,
    })
  })

  test("the log says which models a run called, and without one the sessions do", () => {
    const listed = { ...session, model: { providerID: "near", id: "cheap" } } as LeanBenchRecords.Listed
    expect(LeanBenchRecords.called([listed], [])).toEqual(["near/cheap"])
    const lines = [call("1", "ses_new", 0), call("2", "ses_new", 0), { ...call("3", "ses_old", 0), model: "a/b" }]
    expect(LeanBenchRecords.called([listed], lines)).toEqual(["test/strong"])
  })

  test("the log gives real money and normal price of this run's sessions only", () => {
    const lines = [call("1", "ses_new", 0), call("2", "ses_old", 9)]
    expect(LeanBenchRecords.measure([session as LeanBenchRecords.Listed], lines)).toMatchObject({
      costUsd: 0,
      listUsd: 2,
      tokens: 132,
    })
  })

  const asked = { model: "test/judge", input: 2000, output: 300, usd: 0.25 }

  test("decision calls add their tokens and price, with a log and without one", () => {
    const listed = [session as LeanBenchRecords.Listed]
    expect(LeanBenchRecords.measure(listed, [call("1", "ses_new", 1)], [asked])).toMatchObject({
      costUsd: 1.25,
      listUsd: 2.25,
      tokens: 2432,
      byType: { input: 2100, output: 304 },
    })
    expect(LeanBenchRecords.measure(listed, [], [asked])).toMatchObject({ costUsd: 0.75, listUsd: 0.75, tokens: 2315 })
  })

  const used = {
    tokens: { input: 40, cacheRead: 0, cacheWrite: 0, output: 2, reasoning: 0 },
    costUsd: 0.125,
  }

  test("a replayed answer costs the run what it cost when it was asked", () => {
    const listed = [session as LeanBenchRecords.Listed]
    const own = { ...decision("2", "a", "x", "replay"), session: "ses_new", used }
    // The tap notes a live answer already, and a seeded line is of another session.
    const lines = [own, { ...own, id: "3", source: "decision" as const }, { ...own, id: "4", session: "ses_old" }]
    const measured = LeanBenchRecords.measure(listed, [call("1", "ses_new", 1), ...lines], [asked])
    expect(measured).toMatchObject({ costUsd: 1.375, listUsd: 2.375, tokens: 2474 })
  })

  const fallback = (id: string, more: Partial<LeanLines.Of<"model">> = {}) => {
    const { tokens: _, costUsd: __, listUsd: ___, ...bare } = call(id, "ses_new", 0)
    return { ...bare, name: "decision_fallback", purpose: "decision_fallback" as const, ...more }
  }

  test("the strong model's answer to a decision adds to the price of the sessions", () => {
    const listed = [session as LeanBenchRecords.Listed]
    expect(LeanBenchRecords.measure(listed, [fallback("1", used)])).toMatchObject({
      costUsd: 0.625,
      listUsd: 0.625,
      tokens: 57,
    })
  })

  test("a strong model that answered a decision without saying what it used is unpriced", () => {
    const listed = [session as LeanBenchRecords.Listed]
    const names = (more: Partial<LeanLines.Of<"model">>) => LeanBenchRecords.unpriced(listed, [fallback("1", more)], [])
    expect(names({})).toEqual(["test/strong"])
    expect(names({ status: "failed" })).toEqual(["test/strong"])
    expect(names({ status: "failed", error: "the host is down" })).toEqual([])
    expect(names({ status: "timeout" })).toEqual([])
    expect(names(used)).toEqual([])
  })

  test("a model that used tokens without a price is unpriced, whatever the others cost", () => {
    const listed = [session as LeanBenchRecords.Listed]
    const { costUsd: _, listUsd: __, ...bare } = call("2", "ses_new", 0)
    const none = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }
    const lines = [
      call("1", "ses_new", 0),
      { ...bare, model: "a/bare" },
      { ...call("3", "ses_new", 0), listUsd: 0, model: "a/zero" },
      { ...bare, id: "4", model: "a/unused", tokens: none },
      { ...bare, id: "5", model: "a/other", session: "ses_old" },
    ]
    const calls = [asked, { model: "b/judge", input: 5, output: 1 }, { model: "b/unused", input: 0, output: 0 }]
    expect(LeanBenchRecords.unpriced(listed, lines, calls)).toEqual(["a/bare", "a/zero", "b/judge"])
  })
})

describe("check", () => {
  const run = async (check: string, timeoutMs = 60_000) => {
    const project = await folder()
    await Bun.write(path.join(project, "answer.txt"), "42")
    return LeanBenchRun.check({ ...task("t"), check, timeoutMs }, project, LeanBenchTool.environment(project))
  }

  test("exit code 0 of the command in the project folder is a pass", async () => {
    const read = `bun -e "process.exit((await Bun.file('answer.txt').text()) === '42' ? 0 : 1)"`
    expect(await run(read)).toBe(true)
    expect(await run(read.replace("'42'", "'43'"))).toBe(false)
  })

  test("a check over its time fails", async () => {
    expect(await run(`bun -e "await Bun.sleep(600000)"`, 500)).toBe(false)
  })
})

describe("money of runs that break or are killed", () => {
  const kept = { id: "ses_new", cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }
  const stop = (id: string, seq: number, session = "ses_new") =>
    ({
      v: 1,
      id,
      seq,
      session,
      task: 1,
      attempt: 1,
      agent: "build",
      kind: "stop",
      name: "turn",
      at: 2,
      status: "ok",
      reason: "done",
    }) satisfies LeanLines.Of<"stop">
  const turn = [call("1", "ses_new", 0.25), stop("2", 2)]

  type Step = "create" | "prompt" | "wait" | "active" | "list" | "other"
  const stepOf = (method: string, route: string): Step => {
    if (route === "/api/session") return method === "POST" ? "create" : "other"
    if (route.startsWith("/api/session?")) return "list"
    return (["prompt", "wait", "active"] as const).find((name) => route.endsWith(`/${name}`)) ?? "other"
  }

  /** What the runner writes down for a run of a stand-in for the tool, which `on` lets log, note calls and break. */
  const broken = async (
    on: (step: Step, home: string, project: string) => Promise<unknown> | void,
    more: { arm?: LeanBenchArms.Arm; replay?: LeanLines.Line[] } = {},
  ) => {
    const spy = spyOn(LeanBenchTool, "start").mockImplementation(async ({ home, project }) => ({
      api: async (method: string, route: string) => {
        const step = stepOf(method, route)
        await on(step, home, project)
        if (step === "create") return { data: { id: "ses_new" } }
        if (step === "list") return { data: [kept], cursor: {} }
        return { data: step === "active" ? {} : { outcome: "succeeded" } }
      },
      stop: async () => undefined,
    }))
    try {
      const request: LeanBenchRun.Request = {
        task: { ...task("a"), prompts: ["One", "Two"] },
        arm: more.arm ?? "A",
        run: 1,
        setup,
        out: path.join(await folder(), "out"),
        offline: true,
        leftUsd: 1,
        replay: more.replay ?? [],
      }
      const error = await LeanBenchRun.one(request).catch((error: unknown) => error)
      if (!(error instanceof LeanBenchRun.Broken)) throw new Error("The run did not break")
      expect(error.message).toBe("gone")
      return error.usd
    } finally {
      spy.mockRestore()
    }
  }
  const gone = () => {
    throw new Error("gone")
  }
  const log = (project: string, lines: readonly LeanLines.Line[]) =>
    Bun.write(path.join(project, ".lean/sessions/one.jsonl"), LeanBenchRecords.jsonl(lines))
  /** Breaks between the first turn and the second one, after `before` wrote what the tool left. */
  const between = (before: (home: string, project: string) => Promise<unknown>) => {
    const turns = { ended: false }
    return broken(async (step, home, project) => {
      if (step === "list" && turns.ended) gone()
      if (step !== "active") return
      await before(home, project)
      turns.ended = true
    })
  }

  test("a run that breaks before its first prompt costs nothing, without a log", async () => {
    expect(await broken((step) => (step === "create" ? gone() : undefined))).toBe(0)
  })

  test("a run that breaks once its first prompt was sent has an unknown cost without a log", async () => {
    expect(await broken((step) => (step === "prompt" ? gone() : undefined))).toBeUndefined()
    expect(await between(async () => undefined)).toBeUndefined()
    const empty = async (_: string, project: string) => mkdir(path.join(project, ".lean/sessions"), { recursive: true })
    expect(await between(empty)).toBeUndefined()
  })

  test("the stored answers of a replay are not taken for the log of the run", async () => {
    const replay = [decision("1", "a", "x")]
    const breaks = (at: Step) => broken((step) => (step === at ? gone() : undefined), { arm: "E", replay })
    expect(await breaks("wait")).toBeUndefined()
    expect(await breaks("create")).toBe(0)
  })

  test("a run that breaks between two turns costs what its log says", async () => {
    expect(await between((_, project) => log(project, turn))).toBe(2)
  })

  test("a run that breaks inside a turn has an unknown cost, whatever the log holds", async () => {
    const inside = broken(async (step, _, project) => {
      if (step !== "wait") return
      await log(project, turn)
      gone()
    })
    expect(await inside).toBeUndefined()
  })

  test("a session of a subagent whose turn has no end in the log makes the cost unknown", async () => {
    const child = { ...call("3", "ses_child", 0.25), seq: 1 }
    expect(await between((_, project) => log(project, [...turn, child]))).toBeUndefined()
    expect(await between((_, project) => log(project, [...turn, child, stop("4", 2, "ses_child")]))).toBe(4)
  })

  test("a decision of the strong model that was cut off by its time limit makes the cost unknown", async () => {
    const { tokens: _, costUsd: __, listUsd: ___, ...bare } = call("3", "ses_new", 0)
    const late = { ...bare, purpose: "decision_fallback" as const, status: "timeout" as const }
    expect(await between((_, project) => log(project, [late, ...turn]))).toBeUndefined()
  })

  test("a decision call that is open makes the cost unknown, also when another one ended", async () => {
    const answer = { model: "test/judge", input: 5, output: 1, usd: 0.5 }
    const [first, second] = [{ id: "1" }, { id: "2" }].map(({ id }) => ({
      started: { id, state: "started" },
      answered: { id, state: "answered", ...answer },
      failed: { id, state: "failed" },
    }))
    const noted = (lines: readonly object[]) =>
      between(async (home, project) => {
        await log(project, turn)
        await Bun.write(LeanBenchTool.calls(home), LeanBenchRecords.jsonl(lines))
      })
    expect(await noted([first!.started, second!.started, first!.answered, second!.failed])).toBe(2.5)
    expect(await noted([first!.started, second!.started, second!.answered])).toBeUndefined()
    expect(await noted([first!.started])).toBeUndefined()
  })

  test("the start and the failure of a decision call add no tokens and no price", async () => {
    const file = path.join(await folder(), "calls.jsonl")
    const answer = { id: "1", state: "answered", model: "test/judge", input: 5, output: 1, usd: 0.5 }
    await Bun.write(
      file,
      LeanBenchRecords.jsonl([
        { id: "1", state: "started" },
        { id: "2", state: "started" },
        answer,
        { id: "2", state: "failed" },
      ]),
    )
    const calls = await LeanBenchRecords.calls(file)
    expect(calls).toMatchObject([{ model: "test/judge", input: 5, output: 1, usd: 0.5 }])
    expect(LeanBenchRecords.usd(calls)).toBe(0.5)
  })

  test("a log file that is renamed after it was listed is read under its new name", async () => {
    for (const read of [LeanBenchRecords.read, LeanBenchTool.log]) {
      const project = await folder()
      await log(project, turn)
      const real = Bun.file
      const moved = { count: 0 }
      const spy = spyOn(Bun, "file").mockImplementation(((...given: Parameters<typeof Bun.file>) => {
        if (String(given[0]).endsWith("one.jsonl") && !moved.count++)
          renameSync(String(given[0]), path.join(project, ".lean/sessions/titled.jsonl"))
        return real(...given)
      }) as typeof Bun.file)
      try {
        expect((await read(project)).map((line) => line.id)).toEqual(["1", "2"])
        expect(moved.count).toBe(1)
      } finally {
        spy.mockRestore()
      }
    }
  })

  test("a log file that cannot be read for another reason still fails", async () => {
    const project = await folder()
    await mkdir(path.join(project, ".lean/sessions/one.jsonl"), { recursive: true })
    await expect(LeanBenchRecords.read(project)).rejects.toThrow()
  })

  const input = async (more: Partial<LeanBenchRun.Input> = {}) => ({
    tasks: [task("a")],
    setup,
    out: path.join(await folder(), "out"),
    runs: 1,
    seed: 7,
    arms: ["A" as const],
    limitUsd: 1,
    ...more,
  })
  const never = async (): Promise<LeanBenchRun.Done> => {
    throw new Error("A run was started")
  }
  const fine = (costUsd: number) => async (request: LeanBenchRun.Request) => ({
    result: result(request, costUsd),
    lines: [],
  })
  /** A benchmark that is killed while its run is under way: nothing after the start of the run happens. */
  const killed = (given: LeanBenchRun.Input) =>
    new Promise<void>((resolve, reject) => {
      const hang = () => {
        resolve()
        return new Promise<never>(() => undefined)
      }
      LeanBenchRun.bench(given, hang).then(() => reject(new Error("No run was started")), reject)
    })
  const rows = async (out: string, name: string) =>
    (await Bun.file(path.join(out, name)).text())
      .split("\n")
      .filter(Boolean)
      .map((text) => JSON.parse(text))
  const marked = (out: string) => existsSync(path.join(out, "open.json"))
  /** What the benchmark writes on standard error while `work` runs. */
  const heard = async (work: () => Promise<unknown>) => {
    const said: string[] = []
    const spy = spyOn(process.stderr, "write").mockImplementation(((text: string) => {
      said.push(text)
      return true
    }) as typeof process.stderr.write)
    try {
      await work()
    } finally {
      spy.mockRestore()
    }
    return said.join("")
  }

  test("a killed benchmark counts its open run against the limit of the next starts, once", async () => {
    const given = await input()
    await killed(given)
    expect(marked(given.out)).toBe(true)
    for (const _ of ["second start", "third start"]) {
      expect(await LeanBenchRun.bench(given, never)).toMatchObject({ skipped: 1, results: [] })
      expect(await rows(given.out, "broken.jsonl")).toMatchObject([
        { task: "a", arm: "A", run: 1, usd: 1, known: false },
      ])
      expect(marked(given.out)).toBe(false)
    }
    const left: (number | undefined)[] = []
    await LeanBenchRun.bench({ ...given, limitUsd: 3 }, async (request) => {
      left.push(request.leftUsd)
      return fine(0.5)(request)
    })
    expect(left).toEqual([2])
  })

  test("a folder whose only run broke or was killed belongs to its setup and tasks too", async () => {
    const other = { setup: { ...setup, cheap: "test/other" } }
    const broke = await input()
    await LeanBenchRun.bench(broke, async () => {
      throw new LeanBenchRun.Broken("broken", 0.5)
    })
    const open = await input()
    await killed(open)
    for (const given of [broke, open]) {
      expect(existsSync(path.join(given.out, "results.jsonl"))).toBe(false)
      await expect(LeanBenchRun.bench({ ...given, ...other }, never)).rejects.toThrow("already holds results")
      expect(await LeanBenchRun.bench(given, never)).toMatchObject({ skipped: 1 })
    }
  })

  test("without a limit a killed run counts as the dearest run so far", async () => {
    const given = await input({ limitUsd: undefined, runs: 2 })
    await LeanBenchRun.bench({ ...given, max: 1 }, fine(0.5))
    await killed(given)
    await LeanBenchRun.bench(given, fine(0.5))
    expect(await rows(given.out, "broken.jsonl")).toMatchObject([{ usd: 0.5, known: false }])
  })

  test("a run whose line or result was written before the kill is not counted again", async () => {
    const given = await input({ limitUsd: 3 })
    await killed(given)
    const left = await Bun.file(path.join(given.out, "open.json")).text()
    await LeanBenchRun.bench(given, never)
    await Bun.write(path.join(given.out, "open.json"), left)
    await LeanBenchRun.bench({ ...given, limitUsd: 4 }, fine(0.5))
    expect(await rows(given.out, "broken.jsonl")).toHaveLength(1)
    // The same run in a later start: only its result says that it is over.
    await Bun.write(path.join(given.out, "open.json"), left.replace(/"id":"[^"]+"/, '"id":"later"'))
    await LeanBenchRun.bench({ ...given, limitUsd: 4 }, never)
    expect(await rows(given.out, "broken.jsonl")).toHaveLength(1)
    expect(marked(given.out)).toBe(false)
  })

  test("a run that broke before and is killed the next time counts for both", async () => {
    const given = await input({ limitUsd: 3 })
    await LeanBenchRun.bench(given, async () => {
      throw new LeanBenchRun.Broken("gone", 0.5)
    })
    expect(marked(given.out)).toBe(false)
    await killed(given)
    await LeanBenchRun.bench(given, never)
    expect(await rows(given.out, "broken.jsonl")).toMatchObject([
      { usd: 0.5, known: true },
      { usd: 2.5, known: false },
    ])
  })

  test("a result that cannot be saved counts at the next start", async () => {
    const given = await input()
    const file = path.join(given.out, "results.jsonl")
    const saved = LeanBenchRun.bench(given, async (request) => {
      await mkdir(file)
      return fine(0.5)(request)
    })
    await expect(saved).rejects.toThrow()
    await rm(file, { recursive: true })
    expect(await LeanBenchRun.bench(given, never)).toMatchObject({ skipped: 1 })
    expect(await rows(given.out, "broken.jsonl")).toMatchObject([{ usd: 1, known: false }])
  })

  test("after a normal end the folder has the files it always had", async () => {
    const given = await input({ runs: 2 })
    const said = await heard(() => LeanBenchRun.bench(given, fine(0.1)))
    expect((await readdir(given.out)).sort()).toEqual(["bench.json", "decisions.jsonl", "results.jsonl"])
    expect(said).toBe("")
  })

  const cut = async (file: string) => {
    const text = await Bun.file(file).text()
    await Bun.write(file, text.slice(0, -20))
  }

  test("a cut last line of the results is removed, and its run counts once and is done again", async () => {
    const given = await input({ limitUsd: 3 })
    await killed(given)
    await Bun.write(path.join(given.out, "results.jsonl"), '{"task":"a","setup":"A","ru')
    const said = await heard(async () => {
      const report = await LeanBenchRun.bench({ ...given, limitUsd: 4 }, fine(0.5))
      expect(report.results).toHaveLength(1)
    })
    expect(said).toContain("results.jsonl")
    expect(await rows(given.out, "results.jsonl")).toHaveLength(1)
    expect(await rows(given.out, "broken.jsonl")).toMatchObject([{ usd: 3, known: false }])
    expect(await LeanBenchRun.bench({ ...given, limitUsd: 4 }, never)).toMatchObject({ skipped: 0 })
  })

  test("a cut last line of the broken runs is removed and written again from the open run", async () => {
    const given = await input({ limitUsd: 3 })
    await killed(given)
    const left = await Bun.file(path.join(given.out, "open.json")).text()
    await LeanBenchRun.bench(given, never)
    await Bun.write(path.join(given.out, "open.json"), left)
    await cut(path.join(given.out, "broken.jsonl"))
    expect(await heard(() => LeanBenchRun.bench(given, never))).toContain("broken.jsonl")
    expect(await rows(given.out, "broken.jsonl")).toMatchObject([{ usd: 3, known: false }])
  })

  test("a last line that lacks only its line break is kept and the next one starts below it", async () => {
    const given = await input({ runs: 2 })
    await LeanBenchRun.bench({ ...given, max: 1 }, fine(0.1))
    const file = path.join(given.out, "results.jsonl")
    await Bun.write(file, (await Bun.file(file).text()).trimEnd())
    await LeanBenchRun.bench(given, fine(0.1))
    expect(await rows(given.out, "results.jsonl")).toHaveLength(2)
  })

  test("a line that cannot be read and is not the last one stops the start", async () => {
    for (const name of ["results.jsonl", "broken.jsonl"]) {
      const given = await input()
      await LeanBenchRun.bench(given, fine(0.1))
      const file = path.join(given.out, name)
      const before = existsSync(file)
        ? await Bun.file(file).text()
        : '{"task":"a","arm":"A","run":1,"usd":0,"known":true}\n'
      const text = `{"task":\n${before}`
      await Bun.write(file, text)
      await expect(LeanBenchRun.bench(given, never)).rejects.toThrow(name)
      expect(await Bun.file(file).text()).toBe(text)
    }
  })

  test("the start says which run was killed, what is counted for it and when the limit is in the way", async () => {
    const given = await input()
    const said = "Run 1 of a in arm A was open when the benchmark was killed, so $1.0000 is counted for it"
    await killed(given)
    expect(await heard(() => LeanBenchRun.bench(given, never))).toContain(
      `${said}; a higher limit is needed to go on.\n`,
    )
    const other = await input()
    await killed(other)
    expect(await heard(() => LeanBenchRun.bench({ ...other, limitUsd: 3 }, fine(0.1)))).toContain(`${said}.\n`)
    expect(await heard(() => LeanBenchRun.bench({ ...other, limitUsd: 3 }, never))).not.toContain("killed")
  })
})
