import { afterEach, expect, mock, spyOn, test } from "bun:test"
import * as files from "node:fs/promises"
import path from "node:path"
import type { LeanBenchArms } from "../bench/runner/arms"
import type { Task } from "../bench/runner/index"
import { LeanBenchRecords } from "../bench/runner/records"
import { LeanBenchRun } from "../bench/runner/run"
import { LeanBenchTool } from "../bench/runner/tool"
import { FakeProvider } from "../src/testing/provider"

const open: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

const usage = { input: 1000, output: 100 }

/** A model that writes the answer when the task asks for it. */
const script: FakeProvider.Script = (request) => {
  const messages = request.body.messages ?? []
  const asked = messages.some((message) => FakeProvider.textOf(message.content).includes("Write the answer"))
  if (!asked || messages.some((message) => message.role === "tool")) return { text: "done", usage }
  return { tools: [{ name: "write", input: { path: "answer.txt", content: "42" } }], usage }
}

/** Ten dollars per million tokens, so that a run has a price. */
async function start(answers: FakeProvider.Script, decisionCost = { input: 10, output: 10 }) {
  const provider = FakeProvider.start(answers)
  open.push(provider.stop)
  const settings = provider.settings(["strong", "cheap"], ["judge"]) as { models: Record<string, object> }
  const models = Object.fromEntries(
    Object.entries(settings.models).map(([id, model]) => [
      id,
      { ...model, cost: id === "judge" ? decisionCost : { input: 10, output: 10 } },
    ]),
  )
  const setup: LeanBenchArms.Setup = {
    strong: "test/strong",
    cheap: "test/cheap",
    decisions: [],
    providers: { test: { ...settings, models } },
  }
  const folder = await LeanBenchTool.folder()
  open.push(() => files.rm(folder, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }))
  return { provider, input: { setup, out: path.join(folder, "out"), runs: 1, seed: 1 } }
}

const check = `bun -e "process.exit((await Bun.file('answer.txt').text()) === '42' ? 0 : 1) /* hidden-check */"`
const task = (id: string, prompt: string | readonly string[], more: Partial<Task> = {}): Task => ({
  id,
  files: { "notes.txt": "start" },
  prompts: typeof prompt === "string" ? [prompt] : prompt,
  check,
  timeoutMs: 60_000,
  ...more,
})

test("a task is solved when its check passes, and the failed attempt is in the price", async () => {
  const { provider, input } = await start(script)
  const report = await LeanBenchRun.bench({
    ...input,
    arms: ["A"],
    tasks: [task("solved", "Write the answer"), task("unsolved", "Say hello")],
  })
  const passed = Object.fromEntries(report.results.map((result) => [result.task, result.passed]))
  expect(passed).toEqual({ solved: true, unsolved: false })
  // Three model calls of 1100 tokens at ten dollars per million.
  expect(report.summary[0]!.costUsd).toBeCloseTo(0.033)
  expect(report.summary[0]!.costPerSolvedUsd).toBeCloseTo(0.033)
  expect(report.summary[0]!.tokens).toMatchObject({ input: 3000, output: 300 })
  expect(provider.requests.map((request) => request.body.model)).toEqual(["strong", "strong", "strong"])
  expect(JSON.stringify(provider.requests.map((request) => request.body))).not.toContain("hidden-check")
  const kept = await Bun.file(path.join(input.out, "results.jsonl")).text()
  expect(kept.trim().split("\n")).toHaveLength(2)
})

test("arm B runs the cheap model", async () => {
  const { provider, input } = await start(script)
  const report = await LeanBenchRun.bench({ ...input, arms: ["B"], tasks: [task("solved", "Write the answer")] })
  expect(report.results[0]).toMatchObject({ setup: "B", passed: true })
  expect([...new Set(provider.requests.map((request) => request.body.model))]).toEqual(["cheap"])
})

test("a run over its time is interrupted and not solved, whatever the folder holds", async () => {
  const { input } = await start(() => ({ text: "late", delayMs: 600_000 }))
  const report = await LeanBenchRun.bench({
    ...input,
    arms: ["A"],
    tasks: [task("slow", "Wait", { files: { "answer.txt": "42" }, timeoutMs: 2_000 })],
  })
  expect(report.results[0]).toMatchObject({ passed: false, failure: "timeout" })
})

test("a run that reaches the spending limit is interrupted and no further one starts", async () => {
  const { input } = await start((request) =>
    (request.body.messages ?? []).some((message) => message.role === "tool")
      ? { text: "late", delayMs: 600_000 }
      : { tools: [{ name: "write", input: { path: "answer.txt", content: "42" } }], usage },
  )
  const report = await LeanBenchRun.bench({
    ...input,
    arms: ["A"],
    limitUsd: 0.005,
    tasks: [task("first", "Write"), task("second", "Write")],
  })
  expect(report.results).toHaveLength(1)
  expect(report.results[0]).toMatchObject({ passed: false, failure: "limit" })
  expect(report.skipped).toBe(1)
})

/** What the user sent, as each request to the model shows it. */
const sent = (provider: FakeProvider.Provider) =>
  provider.requests
    .filter((request) => request.kind === "work")
    .map((request) =>
      (request.body.messages ?? []).flatMap((message) => {
        const text = message.role === "user" ? FakeProvider.textOf(message.content) : ""
        return text.startsWith("Step ") ? [text] : []
      }),
    )
const steps = ["Step one", "Step two", "Step three"]

test("three prompts are three turns of one session, each after the answer to the one before", async () => {
  const { provider, input } = await start(() => ({ text: "done", usage, delayMs: 300 }))
  const report = await LeanBenchRun.bench({ ...input, arms: ["A"], tasks: [task("long", steps)] })
  expect(sent(provider)).toEqual([steps.slice(0, 1), steps.slice(0, 2), steps])
  const roles = provider.requests.at(-1)!.body.messages!.map((message) => message.role)
  expect(roles.filter((role) => role !== "system")).toEqual(["user", "assistant", "user", "assistant", "user"])
  expect(report.results).toHaveLength(1)
  expect(report.results[0]).not.toHaveProperty("failure")
  expect(report.results[0]!.costUsd).toBeCloseTo(0.033)
})

test("a spending limit reached in the second turn leaves out the third", async () => {
  const { provider, input } = await start(() => ({ text: "done", usage }))
  const given = task("long", steps, { files: { "answer.txt": "42" } })
  const report = await LeanBenchRun.bench({ ...input, arms: ["A"], limitUsd: 0.015, tasks: [given] })
  expect(sent(provider)).toEqual([steps.slice(0, 1), steps.slice(0, 2)])
  expect(report.results[0]).toMatchObject({ passed: false, failure: "limit" })
})

test("the time limit holds for all turns together", async () => {
  const { provider, input } = await start((request) => ({
    text: "done",
    usage,
    delayMs: JSON.stringify(request.body).includes("Step two") ? 600_000 : 4_000,
  }))
  const given = task("long", steps, { timeoutMs: 8_000 })
  const report = await LeanBenchRun.bench({ ...input, arms: ["A"], tasks: [given] })
  expect(sent(provider)).toEqual([steps.slice(0, 1), steps.slice(0, 2)])
  expect(report.results[0]).toMatchObject({ passed: false, failure: "timeout" })
  // A limit for each turn would end only after 4 and 8 seconds.
  expect(report.results[0]!.tookMs).toBeLessThan(11_000)
})

/** The router asks the decision model, which finds the cheap model good enough. */
const routed =
  (decided: FakeProvider.Answer["usage"]): FakeProvider.Script =>
  (request) => {
    if (request.kind !== "decision") return { text: "done", usage }
    const chances = Object.fromEntries(Object.keys(request.body.questions ?? {}).map((name) => [name, 0.99]))
    return { chances, usage: decided }
  }
const judged = { decisions: ["test/judge"], features: { memory: { enabled: false } } }

test("a run costs more by exactly its priced decision call", async () => {
  const run = async (decided: FakeProvider.Answer["usage"]) => {
    const { provider, input } = await start(routed(decided))
    const setup = { ...input.setup, ...judged }
    const report = await LeanBenchRun.bench({ ...input, setup, arms: ["E"], tasks: [task("one", "Fix the notes")] })
    expect(provider.requests.map((request) => request.kind)).toEqual(["decision", "work"])
    return report.results[0]!
  }
  const free = await run({ input: 0, output: 0 })
  const priced = await run({ input: 2000, output: 300 })
  expect(priced.costUsd - free.costUsd).toBeCloseTo(0.023, 10)
  expect(priced.listUsd - free.listUsd).toBeCloseTo(0.023, 10)
  expect(priced.tokens - free.tokens).toBe(2300)
  expect(priced.byType).toMatchObject({ input: 3000, output: 400 })
})

test("a decision call counts against the spending limit of a run", async () => {
  const { provider, input } = await start(routed({ input: 2000, output: 300 }))
  const report = await LeanBenchRun.bench({
    ...input,
    setup: { ...input.setup, ...judged },
    arms: ["E"],
    limitUsd: 0.02,
    tasks: [task("long", steps)],
  })
  expect(sent(provider).at(-1)).not.toContain("Step two")
  expect(report.results[0]).toMatchObject({ passed: false, failure: "limit" })
})

test("a decision call without a price stops the benchmark and names the model", async () => {
  const { provider, input } = await start(routed({ input: 2000, output: 300 }), { input: 0, output: 0 })
  const report = await LeanBenchRun.bench({
    ...input,
    setup: { ...away(input.setup, { input: 10, output: 10 }, { judge: { input: 0, output: 0 } }), ...judged },
    arms: ["E"],
    limitUsd: 1,
    tasks: [task("first", steps), task("second", steps)],
  })
  expect(sent(provider)).toEqual([["Step one"]])
  expect(report.results).toHaveLength(1)
  expect(report.stopped).toBe("Stopped: test/judge has no known price, so the spending limit cannot be kept")
})

test("a run with a priced and an unpriced paid model stops after that turn and names the unpriced one", async () => {
  const { provider, input } = await start(routed({ input: 2000, output: 300 }))
  const report = await LeanBenchRun.bench({
    ...input,
    setup: { ...away(input.setup, { input: 10, output: 10 }, { cheap: { input: 0, output: 0 } }), ...judged },
    arms: ["E"],
    limitUsd: 1,
    tasks: [task("first", steps), task("second", steps)],
  })
  expect(sent(provider)).toEqual([["Step one"]])
  expect(report.results).toHaveLength(1)
  expect(report.results[0]!.costUsd).toBeCloseTo(0.023)
  expect(report.stopped).toBe("Stopped: test/cheap has no known price, so the spending limit cannot be kept")
})

test("the kept log says what a decision used and cost", async () => {
  const { input } = await start(routed({ input: 2000, output: 300 }))
  const setup = { ...input.setup, ...judged }
  await LeanBenchRun.bench({ ...input, setup, arms: ["E"], tasks: [task("one", "Fix the notes")] })
  const lines = await LeanBenchRecords.read(path.join(input.out, "runs/one-E-1"))
  const decided = lines.filter((line) => line.kind === "decision")
  expect(decided).toHaveLength(1)
  expect(decided[0]!.used).toMatchObject({ tokens: { input: 2000, output: 300 } })
  expect(decided[0]!.used!.costUsd).toBeCloseTo(0.023, 10)
})

test("a paid strong model that answers a decision without its cost stops the benchmark", async () => {
  const { provider, input } = await start((request) =>
    request.kind === "decision" ? { status: 400, text: "not today" } : { text: "done", usage },
  )
  const report = await LeanBenchRun.bench({
    ...input,
    setup: { ...away(input.setup, { input: 10, output: 10 }), ...judged },
    arms: ["E"],
    limitUsd: 1,
    tasks: [task("first", steps), task("second", steps)],
  })
  expect(sent(provider).flat()).not.toContain("Step two")
  expect(report.results).toHaveLength(1)
  expect(report.stopped).toBe("Stopped: test/strong has no known price, so the spending limit cannot be kept")
})

test("a folder that cannot be removed after a run does not lose the run", async () => {
  const { input } = await start(script)
  const real = { ...files }
  const locked: string[] = []
  void mock.module("node:fs/promises", () => ({
    ...real,
    rm: async (target: string) => {
      locked.push(target)
      throw Object.assign(new Error("the folder is locked"), { code: "EBUSY" })
    },
  }))
  try {
    const report = await LeanBenchRun.bench({ ...input, arms: ["A"], tasks: [task("one", "Write the answer")] })
    expect(report).not.toHaveProperty("stopped")
    expect(report.results).toMatchObject([{ task: "one", passed: true }])
    expect(locked).toHaveLength(1)
  } finally {
    void mock.module("node:fs/promises", () => real)
    for (const folder of locked) await real.rm(folder, { recursive: true, force: true })
  }
})

/** The same provider with one more model at an address outside this PC, which no run calls. */
function away(setup: LeanBenchArms.Setup, cost?: object, own: Record<string, object> = {}): LeanBenchArms.Setup {
  const test = setup.providers.test as { models: Record<string, object> }
  const models = {
    ...Object.fromEntries(Object.entries(test.models).map(([id, model]) => [id, { ...model, cost: own[id] ?? cost }])),
    far: { settings: { baseURL: "https://api.invalid/v1" }, cost: { input: 10, output: 10 } },
  }
  return { ...setup, providers: { test: { ...test, models } } }
}

test("a paid model without a price is refused at the start", async () => {
  const { provider, input } = await start(script)
  const tasks = [task("first", "Say hello")]
  const started = LeanBenchRun.bench({ ...input, setup: away(input.setup), arms: ["A"], limitUsd: 1, tasks })
  await expect(started).rejects.toThrow("Not started: test/strong, test/cheap, test/judge has no known price")
  expect(provider.requests).toHaveLength(0)
})

test("a paid answer without a price gives exactly one run, then the stop", async () => {
  const { provider, input } = await start(script)
  const report = await LeanBenchRun.bench({
    ...input,
    setup: away(input.setup, { input: 0, output: 0 }),
    arms: ["B"],
    limitUsd: 1,
    tasks: [task("first", "Say hello"), task("second", "Say hello")],
  })
  expect(report.results).toHaveLength(1)
  expect(report).toMatchObject({
    skipped: 1,
    stopped: "Stopped: test/cheap has no known price, so the spending limit cannot be kept",
  })
  expect(provider.requests).toHaveLength(1)
})

test("each run has a password of its own", async () => {
  const { input } = await start(script)
  const seen = new Set<string>()
  const real = globalThis.fetch
  const spy = spyOn(globalThis, "fetch").mockImplementation(((...given: Parameters<typeof fetch>) => {
    const sent = new Headers(given[1]?.headers).get("authorization")
    if (sent?.startsWith("Basic ")) seen.add(atob(sent.slice(6)))
    return real(...given)
  }) as typeof fetch)
  try {
    await LeanBenchRun.bench({ ...input, arms: ["A"], tasks: [task("first", "Hello"), task("second", "Hello")] })
  } finally {
    spy.mockRestore()
  }
  expect(seen.size).toBe(2)
  for (const sent of seen) expect(sent).toMatch(/^vaxon:[\w-]{43}$/)
})
