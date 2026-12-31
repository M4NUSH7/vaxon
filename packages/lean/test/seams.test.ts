import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import type { Entry } from "../src/features"
import { LeanRuntime } from "../src/runtime"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"
import { LeanTrust } from "../src/trust"
import { LeanTyped } from "../src/typed"

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

async function start(lean: unknown, options: TestTool.Options = {}, models = ["test-model"]) {
  const provider = FakeProvider.start()
  open.push(provider.stop)
  const tool = await TestTool.start({
    ...options,
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: provider.settings(models, ["test-decision"]) },
      ...(lean === undefined ? {} : { lean }),
    },
  })
  open.push(tool.stop)
  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  const rpc = async (method: string, input: unknown) =>
    (await tool.api("POST", `/api/rpc/vaxon.lean/${method}?${at}`, { input })).output
  // The features answer as soon as the project is loaded, which the first request starts.
  await until(() => rpc("settings", {}).catch(() => undefined), Boolean)
  const agents = async () => (await tool.api("GET", `/api/agent?${at}`)).data as any[]
  return { provider, tool, rpc, agents }
}

/** Settings and agent files are read again a moment after they change. */
async function until<A>(read: () => Promise<A>, done: (value: A) => boolean) {
  const end = Date.now() + 20_000
  while (true) {
    const value = await read()
    if (done(value) || Date.now() > end) return value
    await Bun.sleep(100)
  }
}

test("the tool takes the lean section, names a refused value and writes a setting back with its comments", async () => {
  const text = '{\n  // my own note\n  "lean": { "budget": { "per_task": 1 } }\n}\n'
  const { tool, rpc } = await start(undefined, {
    userFiles: { "vaxon.jsonc": text },
    files: { "vaxon.jsonc": '{ "lean": { "budget": { "per_task": 5 } } }' },
  })
  const first = await rpc("settings", {})
  expect(first.settings.budget.per_task).toBe(1)
  expect(first.problems).toHaveLength(1)
  expect(first.problems[0]).toContain("lean.budget.per_task: a project may only lower this limit. Allowed: 0 to 1")

  const refused = await rpc("set", { target: "user", path: ["log", "output"], value: "some" })
  expect(refused.problems.join()).toContain("lean.log.output")
  const file = Bun.file(path.join(tool.home, ".config/vaxon/vaxon.jsonc"))
  expect(await file.text()).toBe(text)

  expect(await rpc("set", { target: "project", path: ["budget", "per_task"], value: 0.5 })).toEqual({ problems: [] })
  expect(await rpc("set", { target: "user", path: ["log", "output"], value: "none" })).toEqual({ problems: [] })
  expect(await rpc("settings", {})).toMatchObject({
    settings: { budget: { per_task: 0.5 }, log: { output: "none" } },
    problems: [],
  })
  expect(await file.text()).toContain("// my own note")
})

test("agents in .jsonc files load while their switch is on, and a wrong file switches its agent off", async () => {
  const files = {
    ".vaxon/agents/reader.jsonc": `{
      // reads only
      "description": "Reads", "mode": "subagent", "model": "test/test-model",
      "system_file": "./reader.md", "tools": ["read"], "limits": { "steps": 7 }, "options": { "temperature": 0 }
    }`,
    ".vaxon/agents/reader.md": "You only read.",
    ".vaxon/agents/explore.jsonc": '{ "mode": "sometimes" }',
    ".vaxon/agents/plain.md": "---\ndescription: Plain\n---\nYou are plain.",
  }
  const { rpc, agents } = await start({ agents: { enabled: true } }, { files })
  const list = await until(agents, (items) => items.some((agent) => agent.id === "reader"))
  expect(list.find((agent) => agent.id === "reader")).toMatchObject({
    description: "Reads",
    mode: "subagent",
    model: { providerID: "test", id: "test-model" },
    system: "You only read.",
    steps: 7,
    request: { body: { temperature: 0 } },
  })
  // Its list of tools is a restriction: nothing that is not on it is allowed.
  const rules: { action: string; resource: string; effect: string }[] = list.find(
    (agent) => agent.id === "reader",
  ).permissions
  const denied = rules.findLastIndex((rule) => rule.action === "*" && rule.resource === "*" && rule.effect === "deny")
  expect(denied).toBeGreaterThan(-1)
  expect(rules.slice(denied + 1).filter((rule) => rule.effect !== "deny")).toEqual([
    { action: "read", resource: "*", effect: "allow" },
    { action: "external_directory", resource: "*", effect: "allow" },
  ])
  expect(list.some((agent) => agent.id === "explore")).toBe(false)
  expect(list.find((agent) => agent.id === "plain")?.system).toBe("You are plain.")
  expect((await rpc("settings", {})).problems.join()).toMatch(/explore\.jsonc: mode: /)

  await rpc("set", { target: "user", path: ["agents", "enabled"], value: false })
  const off = await until(agents, (items) => items.some((agent) => agent.id === "explore"))
  expect(off.find((agent) => agent.id === "reader")).not.toHaveProperty("steps")
})

test("agents in .jsonc files are ignored while their switch is off", async () => {
  const files = {
    ".vaxon/agents/reader.jsonc": '{ "description": "Reads", "mode": "subagent" }',
    ".vaxon/agents/wrong.jsonc": '{ "mode": "sometimes" }',
    ".vaxon/agents/plain.md": "---\ndescription: Plain\n---\nYou are plain.",
  }
  const { rpc, agents } = await start(undefined, { files })
  const list = await until(agents, (items) => items.some((agent) => agent.id === "plain"))
  expect(list.filter((agent) => ["reader", "wrong"].includes(agent.id))).toEqual([])
  expect((await rpc("settings", {})).problems).toEqual([])
})

test("the page is served to this PC behind the password, and only while it is switched on", async () => {
  const { tool, rpc } = await start({ observability: { enabled: true } })
  await rpc("settings", {})
  const get = (route: string, headers: Record<string, string> = {}) => fetch(new URL(route, tool.url), { headers })
  const signedIn = { authorization: `Basic ${btoa(`vaxon:${tool.password}`)}` }

  const shell = await get("/observability")
  expect(shell.status).toBe(200)
  expect(shell.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")
  expect(await shell.text()).toContain("<h1>Observability</h1>")
  const refused = await get("/api/observability/sessions")
  expect([refused.status, refused.headers.get("www-authenticate"), await refused.text()]).toEqual([401, null, ""])
  expect((await get("/api/observability/sessions", { authorization: `Basic ${btoa("vaxon:wrong")}` })).status).toBe(401)
  // The placeholder has no data yet.
  expect((await get("/api/observability/sessions", signedIn)).status).toBe(404)
  for (const [name, value] of [
    ["host", "page.example.com"],
    ["x-forwarded-for", "203.0.113.5"],
    ["origin", "http://evil.example"],
  ] as const)
    for (const route of ["/observability", "/api/observability/sessions"])
      expect((await get(route, { ...signedIn, [name]: value })).status).toBe(403)

  await rpc("set", { target: "user", path: ["observability", "enabled"], value: false })
  const off = await until(
    async () => (await get("/observability")).text(),
    (text) => !text.includes("<h1>Observability</h1>"),
  )
  expect(off).not.toContain("<h1>Observability</h1>")
})

for (const [name, lean, offered] of [
  ["offered as in stock with every switch off", undefined, true],
  ["hidden while a switch is on", { log: { enabled: true } }, false],
] as const)
  test(`the tool that asks a decision model is ${name}`, async () => {
    const { provider, tool } = await start(lean)
    provider.script([{ text: "done" }])
    await tool.prompt(await tool.createSession({ title: "Tools" }), "hello")
    const sent = JSON.stringify(provider.requests[0]!.body)
    expect(sent).toContain("- tools.cd //")
    expect(sent.includes("- tools.classify //")).toBe(offered)
  })

test("with the router off, the first request uses the model that was asked for and not the default", async () => {
  const { provider, tool, rpc } = await start(undefined, {}, ["test-model", "second-model"])
  provider.script([{ text: "one" }, { text: "two" }, { text: "three" }])
  const session = await tool.createSession({ title: "Recent", model: { providerID: "test", id: "second-model" } })
  await tool.prompt(session, "hello")
  const run = await tool.run(["run", "--server", tool.url, "--model", "test/second-model", "hello"])
  expect(run).toMatchObject({ code: 0 })
  await rpc("set", { target: "user", path: ["router", "mode"], value: "fixed" })
  const marked = await tool.run(["run", "--server", tool.url, "--model", "test/second-model", "hello"])
  expect(marked).toMatchObject({ code: 0 })
  const work = provider.requests.filter((request) => request.kind === "work")
  expect(work.map((request) => request.body.model)).toEqual(["second-model", "second-model", "second-model"])
  // The mark goes to the router only.
  expect(JSON.stringify(work[2]!.body)).not.toContain("picked")
})

test("a command's message gets the id its mark was made for, and neither mark nor id reaches the provider", async () => {
  const { provider, tool, rpc } = await start({ log: { enabled: true } })
  provider.script([{ text: "done" }, { text: "done" }])
  const session = await tool.createSession({ title: "Command" })
  const command = async (id?: string) => {
    const response = await fetch(new URL(`/api/session/${session}/command`, tool.url), {
      method: "POST",
      headers: {
        authorization: `Basic ${btoa(`vaxon:${tool.password}`)}`,
        "content-type": "application/json",
        ...(id ? { [LeanTyped.HEADER]: id } : {}),
      },
      body: JSON.stringify({ name: "review", text: "the login page" }),
    })
    expect(response.status).toBe(204)
    await tool.api("POST", `/api/experimental/session/${session}/wait`)
  }
  const id = "msg_0000000000typedcommand0001"
  expect(await rpc("typed", { sessionID: session, messageID: id, text: "/review the TYPED-MARK page" })).toEqual({})
  await command(id)
  await command("no-message-id")
  const messages = (await tool.api("GET", `/api/session/${session}/message`)).data as { id: string; type: string }[]
  const users = messages.filter((message) => message.type === "user").map((message) => message.id)
  expect(users).toHaveLength(2)
  expect(users).toContain(id)
  const sent = JSON.stringify(provider.requests.map((request) => request.body))
  expect(sent).toContain("the login page")
  expect(sent).not.toContain("TYPED-MARK")
  expect(sent).not.toContain(id)
})

test("a prompt of `vaxon run` never sets a mark", async () => {
  const { provider, tool } = await start({ log: { enabled: true } })
  provider.script([{ text: "done" }])
  const seen: string[] = []
  const proxy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch: (request) => {
      const url = new URL(request.url)
      seen.push(url.pathname)
      return fetch(new Request(new URL(url.pathname + url.search, tool.url), request), { decompress: false })
    },
  })
  open.push(() => proxy.stop(true))
  const run = await tool.run(["run", "--server", proxy.url.origin, "--model", "test/test-model", "fix it"])
  expect(run).toMatchObject({ code: 0 })
  expect(seen.some((route) => route.endsWith("/prompt"))).toBe(true)
  expect(seen).not.toContain("/api/rpc/vaxon.lean/typed")
})

test("the fake provider answers a decision model from its script", async () => {
  const { provider, tool } = await start(undefined)
  const questions = [{ type: "predicate", name: "safe", instructions: "Is it safe?" }]
  const code = `return await tools.classify(${JSON.stringify({ model: "test/test-decision", input: "text", questions })})`
  provider.script([{ tools: [{ name: "execute", input: { code } }] }, { text: "done" }], [{ chances: { safe: 0.9 } }])
  await tool.prompt(await tool.createSession({ title: "Decision" }), "decide")
  expect(provider.requests.map((request) => request.kind)).toEqual(["work", "decision", "work"])
  expect(provider.requests[1]!.body).toMatchObject({ model: "test-decision" })
  expect(JSON.stringify(provider.requests[2]!.body.messages)).toContain("0.9")
})

/** Runs two made-up features that give the same notice, one of them twice, and says who got it. */
async function noticed(on: boolean, gate: (told: string[]) => LeanTrust.Gate) {
  const told: string[] = []
  const feature: Entry = {
    folder: "made-up",
    switch: "log",
    stage: "first",
    register: () =>
      Effect.gen(function* () {
        const current = yield* LeanTrust.Current
        current?.notice("a made-up line")
        current?.notice("a made-up line")
      }),
  }
  const problems = await Effect.runPromise(
    Effect.gen(function* () {
      const runtime = yield* LeanRuntime.make({
        folders: { project: "unused", lean: "unused", data: "unused" },
        sources: Effect.succeed([{ scope: "user" as const, value: { log: { enabled: on } } }]),
        write: () => Effect.void,
        features: [feature, { ...feature }],
      })
      // The first stage of a run needs neither the engine nor what it lends.
      yield* runtime.run("first", undefined as never, undefined as never)
      yield* runtime.refresh
      return runtime.problems()
    }).pipe(Effect.provideService(LeanTrust.Current, gate(told)), Effect.scoped),
  )
  return { told, problems }
}

test("a feature's notice reaches the user of a run without a service and stands once in the problems", async () => {
  expect(await noticed(true, (told) => ({ notice: (line) => void told.push(line) }))).toEqual({
    told: ["a made-up line"],
    problems: ["a made-up line"],
  })
})

test("a feature's notice stands once in the problems when the tool runs as a service", async () => {
  // A service has no screen, so its gate drops what it is told.
  expect((await noticed(true, () => ({ notice: () => {} }))).problems).toEqual(["a made-up line"])
})

test("with its switch off a feature gives no notice", async () => {
  expect(await noticed(false, (told) => ({ notice: (line) => void told.push(line) }))).toEqual({
    told: [],
    problems: [],
  })
})
