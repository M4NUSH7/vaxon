import { afterEach, expect, mock, spyOn, test } from "bun:test"
import * as files from "node:fs/promises"
import path from "node:path"
import { LeanBenchArms } from "../bench/runner/arms"
import type { Task } from "../bench/runner/index"
import { LeanBenchOrder } from "../bench/runner/order"
import { LeanBenchRecords } from "../bench/runner/records"
import { LeanBenchRun } from "../bench/runner/run"
import { LeanBenchTool } from "../bench/runner/tool"
import { held, tasks, tuning } from "../bench/tasks/index"
import { LeanSettings } from "../src/settings"
import { FakeProvider } from "../src/testing/provider"
import { runs } from "./fixture/runs"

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
    decisions: ["test/judge"],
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

// On macOS only the process group of the tool and of the check ends.
test.skipIf(process.platform === "darwin")("what the agent and the check leave running ends with the run", async () => {
  const numbers = path.join(await LeanBenchTool.folder(), "numbers")
  open.push(() => files.rm(path.dirname(numbers), { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }))
  // A process group of its own, as a server that the agent starts has.
  const leave = `
    const { spawn } = require("node:child_process")
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" })
    child.unref()
    require("node:fs").appendFileSync(${JSON.stringify(numbers)}, child.pid + "\\n")
  `
  const command = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" leave.cjs`
  const { input } = await start((request) =>
    (request.body.messages ?? []).some((message) => message.role === "tool")
      ? { text: "done", usage }
      : { tools: [{ name: "shell", input: { command, description: "Start a server" } }], usage },
  )
  const report = await LeanBenchRun.bench({
    ...input,
    arms: ["A"],
    tasks: [task("server", "Start the server", { files: { "leave.cjs": leave }, check: "bun leave.cjs" })],
  })
  expect(report.results[0]).toMatchObject({ passed: true })
  const pids = (await Bun.file(numbers).text()).trim().split("\n").map(Number)
  expect(pids).toHaveLength(2)
  for (let tries = 0; pids.some(runs) && tries < 300; tries++) await Bun.sleep(10)
  expect(pids.filter(runs)).toEqual([])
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

test("a turn writes its files before its prompt", async () => {
  const { provider, input } = await start((request) => {
    if (request.kind !== "work") return { text: "done", usage }
    const messages = request.body.messages ?? []
    const last = messages.at(-1)
    const text = messages.map((message) => FakeProvider.textOf(message.content)).join("\n")
    if (last?.role === "user" && text.includes("Step two"))
      return { tools: [{ name: "read", input: { path: "example.js" } }], usage }
    return { text: "done", usage }
  })
  const given = task("long", ["Step one", "Step two"], {
    files: { "answer.txt": "42" },
    turns: [{ "example.js": "// step one\n" }, { "example.js": "// step two\n" }],
  })
  await LeanBenchRun.bench({ ...input, arms: ["A"], tasks: [given] })
  const shown = provider.requests
    .filter((request) => request.kind === "work")
    .flatMap((request) => (request.body.messages ?? []).filter((message) => message.role === "tool"))
    .map((message) => FakeProvider.textOf(message.content))
  expect(shown.some((text) => text.includes("// step two"))).toBe(true)
  expect(shown.every((text) => !text.includes("// step one"))).toBe(true)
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
    const chances = Object.fromEntries(
      Object.keys(request.body.questions ?? {}).map((name) => [name, name.includes("/") ? 0.99 : 0.01]),
    )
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
  expect(sent(provider).flat()).not.toContain("Step two")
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

/** The cheap model always answers wrongly, the strong one rightly. */
const answering: FakeProvider.Script = (request) => {
  if ((request.body.messages ?? []).at(-1)?.role === "tool") return { text: "done", usage }
  const content = request.body.model === "strong" ? "42" : "41"
  return { tools: [{ name: "write", input: { path: "answer.txt", content } }], usage }
}
/** A task that names its check in the settings file of its project, as the tasks of the benchmark do. */
const seen = (id: string) => {
  const quick = [`bun -e "process.exit((await Bun.file('answer.txt').text()) === '42' ? 0 : 1)"`]
  return task(id, "Write the answer", { files: { "vaxon.jsonc": JSON.stringify({ lean: { checks: { quick } } }) } })
}

test("arm D hands over to the strong model when the check of the task keeps failing", async () => {
  const { provider, input } = await start(answering)
  const report = await LeanBenchRun.bench({ ...input, arms: ["D"], tasks: [seen("handed")] })
  const called = provider.requests.map((request) => request.body.model)
  expect(called[0]).toBe("cheap")
  expect(called).toContain("strong")
  expect(report.results[0]).toMatchObject({ setup: "D", passed: true })
})

test("the check of a task finds the runtime also when the caller's PATH does not name it", async () => {
  // A check that cannot start fails like a wrong answer, so only a right one that stays cheap shows it ran.
  const { provider, input } = await start(script)
  const before = process.env.PATH
  process.env.PATH = (before ?? "")
    .split(path.delimiter)
    .filter((folder) => !Bun.which("bun", { PATH: folder }))
    .join(path.delimiter)
  try {
    const report = await LeanBenchRun.bench({ ...input, arms: ["D"], tasks: [seen("found")] })
    expect(report.results[0]).toMatchObject({ passed: true })
    expect([...new Set(provider.requests.map((request) => request.body.model))]).toEqual(["cheap"])
  } finally {
    process.env.PATH = before
  }
})

test("a run leaves the user's own settings folder as it was", async () => {
  const { input } = await start(answering)
  const own = await LeanBenchTool.folder()
  open.push(() => files.rm(own, { recursive: true, force: true }))
  const file = path.join(own, ".config/vaxon/vaxon.jsonc")
  await Bun.write(file, '{ "lean": {} }')
  const names = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"] as const
  const before = names.map((name) => process.env[name])
  Object.assign(process.env, { HOME: own, USERPROFILE: own, XDG_CONFIG_HOME: path.join(own, ".config") })
  try {
    await LeanBenchRun.bench({ ...input, arms: ["D"], tasks: [seen("own")] })
  } finally {
    names.forEach((name, index) => {
      if (before[index] === undefined) delete process.env[name]
      else process.env[name] = before[index]
    })
  }
  expect(await Bun.file(file).text()).toBe('{ "lean": {} }')
  expect((await files.readdir(own, { recursive: true })).sort()).toHaveLength(3)
})

const plain: LeanBenchArms.Setup = {
  strong: "test/strong",
  cheap: "test/cheap",
  decisions: ["test/judge"],
  providers: {},
}
const router = (arm: LeanBenchArms.Arm, setup: LeanBenchArms.Setup) =>
  (LeanBenchArms.settings(arm, setup).lean as { router?: Record<string, unknown> }).router

test("every arm has the trust question off, whatever the setup file says", () => {
  for (const arm of LeanBenchArms.ARMS) {
    const given = { ...plain, features: { trust: { enabled: true } } }
    expect(LeanBenchArms.settings(arm, given).lean).toMatchObject({ trust: { enabled: false } })
  }
})

test("the project of a task cannot say whether it is trusted", () => {
  const value = { trust: { enabled: false } }
  const own = JSON.stringify({ lean: value })
  expect(LeanBenchArms.refused(task("t", "Do it", { files: { "vaxon.jsonc": own } }))).toHaveLength(1)
  const resolved = LeanSettings.resolve([
    { scope: "user", value: {} },
    { scope: "project", value },
  ])
  expect(resolved.settings.trust.enabled).toBe(true)
  expect(resolved.problems).toHaveLength(1)
})

test("the router settings of the setup reach D and E, under what makes the arm, and C has no router", () => {
  const features = { router: { min_chance: 0.9, mode: "off", strong: "test/other" } }
  const setup = { ...plain, features }
  expect(router("C", setup)).toBeUndefined()
  expect(router("D", setup)).toMatchObject({ min_chance: 0.9, mode: "fixed", strong: "test/strong" })
  expect(router("E", setup)).toMatchObject({ min_chance: 0.9, mode: "auto", strong: "test/strong" })
})

test.each([[[]], [["", "  "]]])(
  "a setup whose decisions are %p is refused before a call or a folder",
  async (decisions) => {
    const { provider, input } = await start(script)
    const setup = { ...input.setup, decisions }
    const started = LeanBenchRun.bench({ ...input, setup, arms: ["C"], tasks: [task("one", "Write the answer")] })
    await expect(started).rejects.toThrow("Not started: setup.decisions names no model")
    expect(provider.requests).toHaveLength(0)
    expect(await files.exists(input.out)).toBe(false)
  },
)

test("a problem that switches a feature of an arm off ends the benchmark before the first run", async () => {
  const { provider, input } = await start(script)
  const setup = { ...input.setup, features: { log: { enabled: false } } }
  const started = LeanBenchRun.bench({ ...input, setup, arms: ["A", "C"], tasks: [task("one", "Write the answer")] })
  await expect(started).rejects.toThrow("Not started: arm C: lean.memory.enabled: the memory reads the log")
  expect(provider.requests).toHaveLength(0)
  expect(await files.exists(input.out)).toBe(false)
})

/** The command line of the benchmark, stopped after its first `max` runs: each real run takes seconds. */
async function main(max: number, ...options: string[]) {
  const { input } = await start(() => ({ text: "done", usage }))
  const file = path.join(path.dirname(input.out), "setup.jsonc")
  await Bun.write(file, JSON.stringify({ ...input.setup, decisions: ["test/judge"] }))
  const script = path.join(import.meta.dir, "../bench/runner/main.ts")
  const args = [process.execPath, script, file, input.out, "--runs", "1", "--max", String(max), ...options]
  const child = Bun.spawn(args, { cwd: path.join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" })
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const results = Bun.file(path.join(input.out, "results.jsonl"))
  const ran = (await results.exists()) ? (await results.text()).trim().split("\n") : []
  return { out, error, code, ran: ran.map((line) => `${JSON.parse(line).task} ${JSON.parse(line).setup}`) }
}

/** The first runs of the mixed order of these tasks, which shows which tasks the command line took. */
const first = (own: readonly Task[], max: number) =>
  LeanBenchOrder.order(own, LeanBenchArms.ARMS, 1, 1)
    .slice(0, max)
    .map((job) => `${job.task.id} ${job.arm}`)

// The held half starts with the same task as all tasks together, so it takes a second run to tell them apart.
test.each([
  ["tuning", tuning, 1],
  ["held", held, 2],
])("the command line takes the %s half of the tasks and names it", async (half, own, max) => {
  const got = await main(max, "--half", half)
  expect(got.error).toBe("")
  expect(JSON.parse(got.out)).toMatchObject({ half })
  expect(got.ran).toEqual(first(own, max))
})

test("the command line without a half runs all tasks, and refuses a half it does not know", async () => {
  const all = await main(2)
  expect(all.ran).toEqual(first(tasks, 2))
  expect(JSON.parse(all.out)).not.toHaveProperty("half")
  const wrong = await main(2, "--half", "third")
  expect(wrong.code).not.toBe(0)
  expect(wrong.error).toContain("--half is tuning or held")
  expect(wrong.ran).toEqual([])
})

/** The folder for the log of a run is taken by a file, so the run breaks after its model calls, when the log is kept. */
const blocked = (out: string, id: string, arm: LeanBenchArms.Arm = "A") =>
  Bun.write(path.join(out, `runs/${id}-${arm}-1`), "")
const lost = async (out: string) =>
  (await Bun.file(path.join(out, "broken.jsonl")).text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
/** A file where the log folder of the project belongs, so no log can be read and the run breaks. */
const unlogged = (id: string) => task(id, "Say hello", { files: { ".lean/sessions": "not a folder" } })

test("a run that breaks after a priced call is written down with that price and named in the report", async () => {
  const { provider, input } = await start(script)
  await blocked(input.out, "one")
  const report = await LeanBenchRun.bench({ ...input, arms: ["A"], tasks: [task("one", "Say hello")] })
  expect(provider.requests).toHaveLength(1)
  expect(report.stopped).toStartWith("Stopped: run 1 of one in arm A broke: ")
  expect(await lost(input.out)).toEqual([
    { id: expect.any(String), task: "one", arm: "A", run: 1, usd: expect.closeTo(0.011), known: true },
  ])
  expect(report).toMatchObject({ results: [], summary: [], broken: "Broken runs: $0.0110 spent, in no arm above." })
})

test("a broken run counts its decision calls too", async () => {
  const { input } = await start(routed({ input: 2000, output: 300 }))
  await blocked(input.out, "one", "E")
  const setup = { ...input.setup, ...judged }
  await LeanBenchRun.bench({ ...input, setup, arms: ["E"], tasks: [task("one", "Fix the notes")] })
  expect(await lost(input.out)).toMatchObject([{ usd: expect.closeTo(0.034), known: true }])
})

test("the next start counts a broken run and starts no run that would pass the limit", async () => {
  const { provider, input } = await start(script)
  await blocked(input.out, "one")
  const given = { ...input, arms: ["A" as const], limitUsd: 0.015, tasks: [task("one", "Say hello")] }
  await LeanBenchRun.bench(given)
  const report = await LeanBenchRun.bench(given)
  expect(provider.requests).toHaveLength(1)
  expect(report).toMatchObject({ skipped: 1, broken: "Broken runs: $0.0110 spent, in no arm above." })
  expect(await lost(input.out)).toHaveLength(1)
})

test("a broken run whose log cannot be read counts as all it was allowed to spend", async () => {
  const { input } = await start(script)
  const report = await LeanBenchRun.bench({ ...input, arms: ["A"], limitUsd: 1, tasks: [unlogged("one")] })
  expect(await lost(input.out)).toEqual([
    { id: expect.any(String), task: "one", arm: "A", run: 1, usd: 1, known: false },
  ])
  expect(report).toMatchObject({
    broken: "Broken runs: $1.0000 spent, in no arm above; $1.0000 of it is an upper bound.",
  })
})

test("a broken run with a call of a paid model without a price counts as all it was allowed to spend", async () => {
  const { input } = await start(script)
  await blocked(input.out, "one", "B")
  const setup = away(input.setup, { input: 0, output: 0 })
  await LeanBenchRun.bench({ ...input, setup, arms: ["B"], limitUsd: 1, tasks: [task("one", "Say hello")] })
  expect(await lost(input.out)).toMatchObject([{ usd: 1, known: false }])
})

test("without a limit a broken run of unknown cost counts as the dearest run so far", async () => {
  const { input } = await start(script)
  const plain = [task("one", "Say hello"), task("two", "Say hello")]
  // The run that comes second in this order is the one that breaks, so that a run has a price before it.
  const [, second] = LeanBenchOrder.order(plain, ["A"], 1, input.seed)
  const tasks = plain.map((item) => (item.id === second!.task.id ? unlogged(item.id) : item))
  await LeanBenchRun.bench({ ...input, arms: ["A"], tasks })
  expect(await lost(input.out)).toMatchObject([{ task: second!.task.id, usd: expect.closeTo(0.011), known: false }])
})

test("without a broken run no file of broken runs is written and the report is as before", async () => {
  const { input } = await start(script)
  const report = await LeanBenchRun.bench({ ...input, arms: ["A"], tasks: [task("one", "Say hello")] })
  expect(Object.keys(report).sort()).toEqual(["results", "skipped", "summary"])
  expect(await files.exists(path.join(input.out, "broken.jsonl"))).toBe(false)
})

test("a broken run with a call that the log holds without a price counts as all it was allowed to spend", async () => {
  const { input } = await start((request) =>
    (request.body.messages ?? []).some((message) => message.role === "tool")
      ? { status: 400, text: "not today" }
      : { tools: [{ name: "write", input: { path: "answer.txt", content: "42" } }], usage },
  )
  await blocked(input.out, "one")
  await LeanBenchRun.bench({ ...input, arms: ["A"], limitUsd: 1, tasks: [task("one", "Write")] })
  expect(await lost(input.out)).toEqual([
    { id: expect.any(String), task: "one", arm: "A", run: 1, usd: 1, known: false },
  ])
})

test("a log with a cut line is not taken for the whole cost", async () => {
  const { input } = await start(script)
  await blocked(input.out, "one")
  const cut = task("one", "Say hello", { files: { ".lean/sessions/0000-cut.jsonl": '{"v":1,' } })
  await LeanBenchRun.bench({ ...input, arms: ["A"], limitUsd: 1, tasks: [cut] })
  expect(await lost(input.out)).toMatchObject([{ usd: 1, known: false }])
})

/** Two decision models in a row: the first one gets `first`, the second one answers. */
async function chained(first: FakeProvider.Answer) {
  const decided = routed({ input: 2000, output: 300 }) as (request: FakeProvider.Request) => FakeProvider.Answer
  const { provider, input } = await start((request) =>
    request.kind === "decision" && request.body.model === "judge" ? first : decided(request),
  )
  const test = input.setup.providers.test as { models: Record<string, object> }
  const setup = {
    ...input.setup,
    ...judged,
    decisions: ["test/judge", "test/second"],
    providers: { test: { ...test, models: { ...test.models, second: test.models.judge! } } },
  }
  await blocked(input.out, "one", "E")
  await LeanBenchRun.bench({ ...input, setup, arms: ["E"], limitUsd: 1, tasks: [task("one", "Fix the notes")] })
  expect(provider.requests.map((request) => request.body.model)).toEqual(["judge", "second", "cheap"])
  return lost(input.out)
}

test("a broken run with a decision call that was cut off by its time limit has an unknown cost", async () => {
  expect(await chained({ delayMs: 600_000 })).toMatchObject([{ usd: 1, known: false }])
})

test("a broken run with a decision call that failed costs what the others cost", async () => {
  expect(await chained({ status: 400, text: "not today" })).toMatchObject([{ usd: expect.closeTo(0.034), known: true }])
})

test.each([
  ["a call of the turn", "A"],
  ["a decision of the strong model", "E"],
] as const)("a run that breaks while %s is open has an unknown cost", async (_, arm) => {
  const { provider, input } = await start((request) =>
    request.kind === "decision" ? { status: 400, text: "not today" } : { text: "late", delayMs: 600_000 },
  )
  const real = globalThis.fetch
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (...given: Parameters<typeof fetch>) => {
    const asked = provider.requests.some((request) => request.kind !== "decision")
    if (asked && String(given[0]).includes("/api/session?")) throw new Error("the list is gone")
    return real(...given)
  }) as typeof fetch)
  try {
    const setup = { ...input.setup, ...judged }
    await LeanBenchRun.bench({ ...input, setup, arms: [arm], limitUsd: 1, tasks: [task("one", "Fix the notes")] })
  } finally {
    spy.mockRestore()
  }
  expect(await lost(input.out)).toMatchObject([{ usd: 1, known: false }])
})
