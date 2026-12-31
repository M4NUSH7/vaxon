import { afterEach, expect, test } from "bun:test"
import path from "node:path"
import type { Attempt } from "../src/services"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

async function start(
  route = "",
  mode = "auto",
  script?: FakeProvider.Script,
  lean: Record<string, unknown> = {},
  strongPrice = 0,
  more: {
    readonly settings?: Record<string, unknown>
    readonly prices?: Record<string, number>
    readonly userFiles?: Record<string, string>
  } = {},
) {
  const provider = FakeProvider.start(script ?? (() => ({ text: "done" })))
  open.push(provider.stop)
  const test = provider.settings(["default", "main", "small", "strong"], ["test-decision"]) as { models: any }
  // Dollars for a million tokens.
  test.models.strong.cost = { input: strongPrice, output: strongPrice }
  for (const [model, input] of Object.entries(more.prices ?? {})) test.models[model].cost = { input, output: input }
  const tool = await TestTool.start({
    ...(more.userFiles ? { userFiles: more.userFiles } : {}),
    settings: {
      ...more.settings,
      model: "test/default",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test },
      lean: { router: { mode, strong: "test/strong" }, decision: { chain: ["test/test-decision"] }, ...lean },
    },
    env: { LEAN_TEST_ROUTE: route },
    preload: path.join(import.meta.dir, "fixture/router-attach/stubs.ts"),
  })
  open.push(tool.stop)
  return { provider, tool }
}

const work = (provider: FakeProvider.Provider) => provider.requests.filter((request) => request.kind === "work")
const models = (provider: FakeProvider.Provider) => work(provider).map((request) => request.body.model)

/** Waits for a state; the test's own time limit ends a wait that never comes true. */
async function until(done: () => boolean | Promise<boolean>) {
  while (!(await done())) await Bun.sleep(50)
}

test("the first request of a message waits for the router and goes to its model", async () => {
  const { provider, tool } = await start()
  await tool.prompt(await tool.createSession(), "add a button")
  expect(models(provider)).toEqual(["main"])
})

test("a subagent gets a model of its own before its first request", async () => {
  const called = (request: FakeProvider.Request) => request.body.messages?.some((message) => message.role === "tool")
  const { provider, tool } = await start("", "auto", (request) =>
    request.kind === "work" && request.body.model === "main" && !called(request)
      ? { tools: [{ name: "subagent", input: { agent: "general", description: "look around", prompt: "find it" } }] }
      : { text: "done" },
  )
  await tool.prompt(await tool.createSession(), "add a button")
  await until(() => models(provider).includes("small"))
  expect(models(provider)[0]).toBe("main")
})

test("a model named on the command line is left alone", async () => {
  const { provider, tool } = await start()
  expect(await tool.run(["run", "--server", tool.url, "--model", "test/default", "hello"])).toMatchObject({ code: 0 })
  expect(models(provider)).toEqual(["default"])
})

test("a router that fails leaves the message to the strong model", async () => {
  const { provider, tool } = await start("broken")
  await tool.prompt(await tool.createSession(), "add a button")
  expect(models(provider)).toEqual(["strong"])
})

test("with the router switched off nothing of it is registered", async () => {
  const { provider, tool } = await start("", "off")
  await tool.prompt(await tool.createSession(), "add a button")
  expect(models(provider)).toEqual(["default"])
  expect(tool.output()).not.toContain("router registered")
})

test("with the router switched on it is registered", async () => {
  const { tool } = await start()
  await tool.prompt(await tool.createSession(), "add a button")
  expect(tool.output()).toContain("router registered")
})

const spent = { limits: { enabled: true } }

test("with the project budget used up a run without a user sends nothing to a model", async () => {
  const { provider, tool } = await start("spent", "auto", undefined, spent)
  const run = await tool.run(["run", "--server", tool.url, "hello"])
  expect(run.code).not.toBe(0)
  expect(work(provider)).toEqual([])
})

test("with the project budget used up the user can let a message through", async () => {
  const { provider, tool } = await start("spent", "auto", undefined, spent)
  const session = await tool.createSession()
  const sent = tool.prompt(session, "hello")
  const forms = async () => (await tool.api("GET", `/api/session/${session}/form`)).data as any[]
  await until(async () => (await forms()).length > 0)
  expect(work(provider)).toEqual([])
  const form = (await forms())[0]
  await tool.api("POST", `/api/session/${session}/form/${form.id}/reply`, { answer: { answer: "continue" } })
  await sent
  expect(models(provider)).toEqual(["default"])
})

test("after failed checks the strong model takes over and reads what was tried", async () => {
  const { provider, tool } = await start("checks", "auto", undefined, { checks: { mode: "report" } })
  const session = await tool.createSession()
  await tool.prompt(session, "add a button")
  await until(async () => (await tool.api("GET", `/api/session/${session}`)).data.model?.id === "strong")
  await tool.api("POST", `/api/session/${session}/prompt`, { text: "go on", metadata: { source: "checks" } })
  await tool.api("POST", `/api/experimental/session/${session}/wait`)
  expect(models(provider)).toEqual(["main", "strong"])
  expect(JSON.stringify(work(provider).at(-1)!.body.messages)).toContain("the check fails")
})

test("a message sent while the strong model works on an escalated task leaves it there, and it escalates once", async () => {
  const hold = Promise.withResolvers<void>()
  const answered = (request: FakeProvider.Request) => JSON.stringify(request.body.messages).includes("held back")
  const { provider, tool } = await start(
    "checks",
    "auto",
    async (request) => {
      if (request.kind !== "work" || request.body.model !== "strong" || answered(request)) return { text: "done" }
      await hold.promise
      return { tools: [{ name: "shell", input: { command: "echo held back", description: "wait" } }] }
    },
    { checks: { mode: "report" } },
  )
  const session = await tool.createSession()
  await tool.prompt(session, "add a button")
  await until(async () => (await tool.api("GET", `/api/session/${session}`)).data.model?.id === "strong")
  await tool.api("POST", `/api/session/${session}/prompt`, { text: "go on", metadata: { source: "checks" } })
  await until(() => models(provider).includes("strong"))
  await tool.api("POST", `/api/session/${session}/prompt`, { text: "also rename it" })
  hold.resolve()
  await tool.api("POST", `/api/experimental/session/${session}/wait`)
  expect(models(provider)[0]).toBe("main")
  expect(new Set(models(provider).slice(1))).toEqual(new Set(["strong"]))
  expect(JSON.stringify(work(provider).at(-1)!.body.messages)).toContain("also rename it")
  const notes = JSON.stringify(work(provider).at(-1)!.body.messages).split("The stronger model takes over").length - 1
  expect(notes).toBe(1)
})

/** The tool's own rule and decisions: every chance is 0.5, too low without a check, so no cheap model is good enough. */
const real = (router: Record<string, unknown>, budget: Record<string, unknown>, strongPrice: number) =>
  start(
    "real",
    "auto",
    undefined,
    { router: { mode: "auto", strong: "test/strong", allowed: ["test/small", "test/strong"], ...router }, budget },
    strongPrice,
  )
const decisions = (provider: FakeProvider.Provider) => provider.requests.filter((item) => item.kind === "decision")

// One try is taken as 24,000 tokens, so $100 for a million makes it $2.40.
test.each([
  ["above the budget of a task", {}, { per_task: 0.5 }, 100, "above the limit"],
  ["above what is left for the project", {}, { per_task: 5, per_project: 1 }, 100, "left for the project"],
  ["denied", { deny: ["test/strong"] }, {}, 0, "deny list"],
  ["not connected", { strong: "gone/strong" }, {}, 0, "not connected"],
])("with no cheap model good enough and the strong one %s the user is asked", async (_, router, budget, price, why) => {
  const { provider, tool } = await real(router, budget, price)
  const session = await tool.createSession()
  const sent = tool.prompt(session, "add a button")
  const forms = async () => (await tool.api("GET", `/api/session/${session}/form`)).data as any[]
  await until(async () => (await forms()).length > 0 || work(provider).length > 0)
  expect(work(provider)).toEqual([])
  expect(decisions(provider)).toHaveLength(1)
  const form = (await forms())[0]
  expect(form.fields[0].title).toContain(why)
  await tool.api("POST", `/api/session/${session}/form/${form.id}/reply`, { answer: { answer: "continue" } })
  await sent
  expect(models(provider)).toEqual(["default"])
  expect(provider.requests.map((request) => request.body.model)).not.toContain("strong")
})

test("with no cheap model good enough a strong model within the budget does the task", async () => {
  const { provider, tool } = await real({}, { per_task: 5 }, 100)
  await tool.prompt(await tool.createSession(), "add a button")
  expect(decisions(provider)).toHaveLength(1)
  expect(models(provider)).toEqual(["strong"])
})

const answered = (request: FakeProvider.Request) => request.body.messages?.some((message) => message.role === "tool")

test("a subagent call that names a denied model does not reach it", async () => {
  const input = { agent: "general", description: "look around", prompt: "find it", model: "test/default" }
  const { provider, tool } = await start(
    "",
    "auto",
    (request) =>
      request.kind === "work" && request.body.model === "main" && !answered(request)
        ? { tools: [{ name: "subagent", input }] }
        : { text: "done" },
    { router: { mode: "auto", strong: "test/strong", deny: ["test/default"] } },
  )
  await tool.prompt(await tool.createSession(), "add a button")
  await until(() => models(provider).some((model) => model !== "main"))
  expect(models(provider).find((model) => model !== "main")).toBe("small")
  expect(models(provider)).not.toContain("default")
})

test("a program of the model cannot name a denied model, and goes on after the refusal", async () => {
  const code = `try { return await llm("hello", { model: "test/default" }) } catch (error) { return "refused: " + error.message }`
  const { provider, tool } = await start(
    "",
    "auto",
    (request) =>
      request.kind === "work" && request.body.model === "main" && !answered(request)
        ? { tools: [{ name: "execute", input: { code } }] }
        : { text: "done" },
    { router: { mode: "auto", strong: "test/strong", deny: ["test/default"] } },
    0,
    { settings: { experimental: { full_codemode: true, codemode_agents: true } } },
  )
  await tool.prompt(await tool.createSession(), "add a button")
  expect(provider.requests.map((request) => request.body.model)).not.toContain("default")
  expect(JSON.stringify(work(provider).at(-1)!.body.messages)).toContain("refused: ")
  expect(JSON.stringify(work(provider).at(-1)!.body.messages)).toContain("lean.router.deny")
})

test("without the limits the project budget stops the message after the one that used it up", async () => {
  const { provider, tool } = await start(
    "",
    "auto",
    (request) => ({ text: "done", ...(request.kind === "work" ? { usage: { input: 10_000, output: 0 } } : {}) }),
    { log: { enabled: true }, budget: { per_task: 100, per_project: 3 } },
    0,
    // One message of 10,000 tokens costs $2.
    { prices: { main: 200 } },
  )
  const session = await tool.createSession()
  await tool.prompt(session, "add a button")
  await tool.prompt(session, "add another one")
  const sent = tool.prompt(session, "and a third one")
  const forms = async () => (await tool.api("GET", `/api/session/${session}/form`)).data as any[]
  await until(async () => (await forms()).length > 0 || work(provider).length > 2)
  expect(work(provider)).toHaveLength(2)
  const status = await tool.api("POST", `/api/rpc/vaxon.lean/status?${at(tool)}`, { input: { sessionID: session } })
  expect(status.output.spentUsd).toBeCloseTo(4)
  await tool.api("POST", `/api/session/${session}/form/${(await forms())[0].id}/reply`, { answer: { answer: "stop" } })
  await sent.catch(() => undefined)
})

const at = (tool: TestTool.Tool) => `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`

/** The last state of each attempt, in the order they began. */
async function attempts(tool: TestTool.Tool) {
  const text = await Bun.file(path.join(tool.project, ".lean/attempts.jsonl"))
    .text()
    .catch(() => "")
  const rows = text.split("\n").flatMap((line) => (line ? [JSON.parse(line) as Attempt] : []))
  return [...new Map(rows.map((row) => [row.id, row])).values()]
}

test("each message leaves one finished attempt with its cost, and a failed one is learned", async () => {
  const state = { status: undefined as number | undefined }
  const { tool } = await start(
    "",
    "auto",
    () => ({ text: "done", status: state.status, usage: { input: 1_000, cached: 100, output: 10 } }),
    { log: { enabled: true }, budget: { per_task: 100, per_project: 100 } },
    0,
    { prices: { main: 10 } },
  )
  const session = await tool.createSession()
  await tool.prompt(session, "review the change")
  await until(async () => (await attempts(tool)).some((attempt) => attempt.endedAt !== undefined))
  expect(await attempts(tool)).toEqual([
    expect.objectContaining({
      session,
      task: 1,
      attempt: 1,
      agent: "build",
      taskKind: "review",
      risk: "normal",
      model: "test/main",
      pickedBy: "router",
      tokensIn: 1_000,
      tokensCached: 100,
      tokensOut: 10,
    }),
  ])
  const [first] = await attempts(tool)
  expect(first!.costUsd).toBeGreaterThan(0)
  expect(first!.failure).toBeUndefined()

  state.status = 400
  await tool.prompt(session, "fix the bug").catch(() => undefined)
  await until(async () => (await attempts(tool)).at(-1)?.failure !== undefined)
  expect((await attempts(tool)).at(-1)).toMatchObject({ task: 2, attempt: 1, taskKind: "fix", failure: "provider" })
  const learned = path.join(tool.home, ".local/share/vaxon/lean.db")
  await until(() => Bun.file(learned).exists())
})

test("a try that fails the checks and the one that repairs it are two attempts, each with its result", async () => {
  const provider = FakeProvider.start([
    { tools: [{ name: "shell", input: { command: "echo bad > bad.txt", description: "write" } }] },
    { text: "done" },
    { tools: [{ name: "shell", input: { command: "echo good > good.txt", description: "write" } }] },
    { text: "done" },
  ])
  open.push(provider.stop)
  const tool = await TestTool.start({
    settings: {
      model: "test/default",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: provider.settings(["default", "strong"]) },
      lean: {
        log: { enabled: true },
        router: { mode: "fixed", strong: "test/strong", strong_after_failures: 1 },
        checks: { mode: "return", max_returns: 2, full: ["git hash-object good.txt"] },
      },
    },
  })
  open.push(tool.stop)
  const session = await tool.createSession()
  await tool.prompt(session, "add a button")
  await until(async () => (await attempts(tool)).filter((attempt) => attempt.endedAt !== undefined).length === 2)
  expect(models(provider)).toEqual(["default", "default", "strong", "strong"])
  expect(await attempts(tool)).toEqual([
    expect.objectContaining({ task: 1, attempt: 1, model: "test/default", verdict: "UNPROVEN", failure: "model" }),
    expect.objectContaining({ task: 1, attempt: 2, model: "test/strong", pickedBy: "escalation", verdict: "PROVEN" }),
  ])
  expect((await attempts(tool))[1]!.failure).toBeUndefined()
})

test("with the router off a picked model is answered while a plugin still loads", async () => {
  const { tool } = await start("", "off", undefined, {}, 0, {
    userFiles: {
      "plugins/slow/index.ts": `import { existsSync, writeFileSync } from "node:fs"
import path from "node:path"
const home = path.resolve(import.meta.dir, "../../../..")
export default { id: "slow", async setup() {
  writeFileSync(path.join(home, "loading"), "")
  while (!existsSync(path.join(home, "go"))) await new Promise((done) => setTimeout(done, 50))
} }
`,
    },
  })
  try {
    const session = await tool.createSession()
    const change = (headers: Record<string, string>) =>
      fetch(new URL(`/api/session/${session}/model`, tool.url), {
        method: "POST",
        headers: {
          authorization: `Basic ${btoa(`vaxon:${tool.password}`)}`,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify({ model: { providerID: "test", id: "small" } }),
      }).then((response) => response.status)
    expect(await change({})).toBe(204)
    void tool.api("GET", `/api/agent?${at(tool)}`).catch(() => undefined)
    await until(() => Bun.file(path.join(tool.home, "loading")).exists())
    const answer = change({ "x-vaxon-picked-model": "test%2Fsmall" })
    expect(await Promise.race([answer, Bun.sleep(4_000)])).toBe(204)
  } finally {
    await Bun.write(path.join(tool.home, "go"), "")
  }
})

/** Signs the provider "sub" in, as a subscription does, without a key. */
const SIGN_IN = `export default { id: "sign-in", async setup(ctx) {
  await ctx.integration.transform((editor) => {
    editor.method.update({
      integrationID: "sub",
      method: { id: "browser", type: "oauth", label: "Sign in" },
      authorize: async () => ({
        url: "https://sign-in.invalid",
        instructions: "",
        mode: "auto",
        callback: Promise.resolve({
          type: "oauth", methodID: "browser", access: "access", refresh: "refresh", expires: Date.now() + 3_600_000,
        }),
      }),
    })
  })
} }
`

test("a signed-in model without a price is chosen, and left out once it refuses", async () => {
  const state = { refuses: false }
  const answer = (request: FakeProvider.Request) =>
    request.kind === "decision"
      ? { chances: { "sub/plan": 0.99 } }
      : state.refuses && request.body.model === "plan"
        ? { status: 402, text: "usage limit reached" }
        : { text: "done" }
  const provider = FakeProvider.start(answer)
  open.push(provider.stop)
  const paid = provider.settings(["default", "strong"], ["test-decision"]) as { models: Record<string, any> }
  const sub = provider.settings(["plan"]) as { models: Record<string, any> }
  paid.models.strong.cost = { input: 1, output: 1 }
  delete sub.models.plan.cost
  const tool = await TestTool.start({
    userFiles: { "plugins/sign-in/index.ts": SIGN_IN },
    settings: {
      model: "test/default",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: paid, sub },
      lean: {
        router: { mode: "auto", strong: "test/strong", allowed: ["sub/plan", "test/strong"] },
        decision: { chain: ["test/test-decision"] },
      },
    },
    env: { LEAN_TEST_ROUTE: "real" },
    preload: path.join(import.meta.dir, "fixture/router-attach/stubs.ts"),
  })
  open.push(tool.stop)
  const first = await tool.createSession()
  // Before the sign-in the model has no known price.
  await tool.prompt(first, "add a button")
  expect(models(provider)).toEqual(["strong"])
  await tool.api("POST", `/api/integration/sub/connect/oauth?${at(tool)}`, { methodID: "browser", inputs: {} })
  const connected = async () => (await tool.api("GET", `/api/integration/sub?${at(tool)}`)).data.connections.length > 0
  await until(connected)
  await tool.prompt(await tool.createSession(), "add a button")
  expect(models(provider).at(-1)).toBe("plan")
  state.refuses = true
  const session = await tool.createSession()
  await tool.prompt(session, "add a button").catch(() => undefined)
  state.refuses = false
  await Bun.sleep(1_000)
  await tool.prompt(session, "add another button")
  expect(models(provider).at(-1)).toBe("strong")
})

test("with the router off and the limits on a model picked by hand stops at a used up project budget", async () => {
  const provider = FakeProvider.start((request) => ({
    text: "done",
    ...(request.kind === "work" ? { usage: { input: 10_000, output: 0 } } : {}),
  }))
  open.push(provider.stop)
  const test = provider.settings(["default"]) as { models: Record<string, any> }
  test.models.default.cost = { input: 200, output: 200 }
  const tool = await TestTool.start({
    settings: {
      model: "test/default",
      providers: { test },
      // One message of 10,000 tokens costs $2.
      lean: { log: { enabled: true }, limits: { enabled: true }, budget: { per_task: 100, per_project: 1 } },
    },
  })
  open.push(tool.stop)
  await tool.prompt(await tool.createSession(), "add a button")
  await until(async () => (await attempts(tool)).some((attempt) => attempt.endedAt !== undefined))
  const run = await tool.run(["run", "--server", tool.url, "--model", "test/default", "hello"])
  expect(run.code).not.toBe(0)
  expect(work(provider)).toHaveLength(1)
})
