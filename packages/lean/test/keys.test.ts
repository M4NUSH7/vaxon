import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { IntegrationEditor } from "@vaxon/plugin/effect/integration"
import type { ProviderEditor } from "@vaxon/plugin/effect/provider"
import { Effect, Logger, Ref } from "effect"
import { LeanFeatures } from "../src/features"
import type { Lean } from "../src/lean"
import { LeanRuntime } from "../src/runtime"
import { LeanSecrets } from "../src/secrets"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"

const PRINT = path.join(import.meta.dir, "fixture/keys/print.mjs")
const made = (name: string) => `made-up-${name}-0a1b2c3d4e5f`

// What the server is started with. None of these is a real key.
const SECRET = {
  MISTRAL_API_KEY: made("provider"),
  HOUSE_MODEL: made("configured"),
  HOUSE_COPY: made("setting"),
  EXAMPLE_TOKEN: made("name"),
  EXAMPLE_NOTE: ["sk", made("value")].join("-"),
}
const VISIBLE = { EXAMPLE_PLAIN: "visible", EXAMPLE_KEPT_TOKEN: made("kept") }
const ON = { keys: { enabled: true }, keep_env: ["EXAMPLE_KEPT_TOKEN"] }
type Env = Record<string, string | undefined>

const open: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

/** The environment a child wrote down when it ran. */
async function read(file: string): Promise<Env> {
  const end = Date.now() + 20_000
  while (!existsSync(file) && Date.now() < end) await Bun.sleep(50)
  return await Bun.file(file).json()
}

/** What each kind of child gets from a tool with these settings. */
async function children(lean: unknown) {
  const provider = FakeProvider.start()
  open.push(provider.stop)
  const house = provider.settings(["house-model"])
  const tool = await TestTool.start({
    env: { ...SECRET, ...VISIBLE },
    files: { "print.mjs": await Bun.file(PRINT).text() },
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: {
        test: provider.settings(),
        house: {
          ...house,
          env: ["HOUSE_MODEL"],
          settings: { ...(house.settings as object), apiKey: "{env:HOUSE_COPY}" },
        },
      },
      mcp: {
        servers: {
          printer: {
            type: "local",
            command: [process.execPath, "print.mjs", "mcp.json"],
            environment: { EXAMPLE_OWN_TOKEN: made("own"), EXAMPLE_NOTE: made("own") },
          },
        },
      },
      ...(lean === undefined ? {} : { lean }),
    },
  })
  open.push(tool.stop)
  const result = (name: string) => read(path.join(tool.project, `${name}.json`))
  const session = await tool.createSession({ title: "Keys" })
  const typed = (name: string) =>
    tool.api("POST", `/api/session/${session}/shell`, { command: `bun print.mjs ${name}.json` })

  const code = 'return await tools.shell({ command: "bun print.mjs agent.json" })'
  provider.script([{ tools: [{ name: "execute", input: { code } }] }, { text: "done" }])
  await tool.prompt(session, "print the environment")
  await typed("typed")
  // What a shell needs to start, as the interface would send it.
  const base = ["PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC"]
  const environment = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => base.includes(name.toUpperCase()))),
    ...SECRET,
    ...VISIBLE,
    INTERFACE_TOKEN: made("interface"),
    INTERFACE_PLAIN: "visible",
  }
  await tool.api("PUT", `/api/session/${session}/environment`, { variables: environment })
  await typed("interface")
  await tool.api("POST", `/api/pty?location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`, {
    command: process.execPath,
    args: ["print.mjs", "terminal.json"],
  })
  return {
    tool,
    agent: await result("agent"),
    typed: await result("typed"),
    interface: await result("interface"),
    terminal: await result("terminal"),
    mcp: await result("mcp"),
  }
}

test("commands, terminals and MCP servers start without the keys", async () => {
  const { tool, ...env } = await children(ON)
  for (const child of [env.agent, env.typed]) expect(child).toMatchObject(VISIBLE)
  for (const name of Object.keys(SECRET)) {
    expect([name, env.agent[name], env.typed[name], env.interface[name]]).toEqual([
      name,
      undefined,
      undefined,
      undefined,
    ])
    // A terminal cannot leave a variable out, so it is empty there.
    expect([name, env.terminal[name] ?? ""]).toEqual([name, ""])
  }
  expect(env.terminal).toMatchObject(VISIBLE)
  expect(env.interface).toMatchObject({ ...VISIBLE, INTERFACE_PLAIN: "visible" })
  expect(env.interface).not.toHaveProperty("INTERFACE_TOKEN")
  // What the user wrote for a server is meant for it, also under a name that would go.
  expect(env.mcp).toEqual({ ...VISIBLE, EXAMPLE_OWN_TOKEN: made("own"), EXAMPLE_NOTE: made("own") })

  await tool.end()
  const logs = await Array.fromAsync(new Bun.Glob("**/*.log").scan({ cwd: tool.home, dot: true, absolute: true }))
  const log = (await Promise.all(logs.map((file) => Bun.file(file).text()))).join("\n")
  expect(log).toContain("keys removed from an environment")
  for (const [name, value] of Object.entries(SECRET)) {
    expect(log).toContain(name)
    expect(log).not.toContain(value)
  }
})

test("with the switch off every child gets the environment as it is", async () => {
  const { tool: _, ...env } = await children(undefined)
  for (const child of [env.agent, env.typed, env.interface, env.terminal])
    expect(child).toMatchObject({ ...SECRET, ...VISIBLE })
  expect(env.interface).toHaveProperty("INTERFACE_TOKEN", made("interface"))
  expect(env.mcp).toMatchObject({ ...SECRET, ...VISIBLE, EXAMPLE_NOTE: made("own") })
})

/** A tool with the printing server in the settings of the project or of the user, and what it says about it. */
async function printer(owner: "project" | "user", options: Pick<TestTool.Options, "userFiles" | "env">) {
  const server = {
    type: "local",
    command: [process.execPath, "print.mjs", "mcp.json"],
    environment: { EXAMPLE_OWN_TOKEN: made("own") },
  }
  const waiting = { ...server, command: [process.execPath, "print.mjs", "waiting.json"], disabled: true }
  const settings = { mcp: { servers: { printer: server, waiting } } }
  const tool = await TestTool.start({
    ...options,
    ...(owner === "user" ? { settings } : {}),
    files: {
      "print.mjs": await Bun.file(PRINT).text(),
      ...(owner === "project" ? { "vaxon.json": JSON.stringify(settings) } : {}),
    },
  })
  open.push(tool.stop)
  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  const until = async <Value>(what: string, get: () => Promise<Value | undefined>) => {
    const end = Date.now() + 20_000
    while (Date.now() < end) {
      const value = await get()
      if (value !== undefined) return value
      await Bun.sleep(50)
    }
    throw new Error(`Timed out waiting for ${what}`)
  }
  return {
    tool,
    until,
    started: () => existsSync(path.join(tool.project, "mcp.json")),
    problems: async (): Promise<readonly string[]> =>
      (await tool.api("POST", `/api/rpc/vaxon.lean/settings?${at}`, { input: {} })).output.problems,
    reason: () =>
      until<string>("the reason", async () => {
        const { data } = await tool.api("GET", `/api/mcp?${at}`)
        return data.find((item: { name: string }) => item.name === "printer")?.status.error
      }),
    connect: (name: "printer" | "waiting") => tool.api("POST", `/api/experimental/mcp/${name}/connect?${at}`),
  }
}

test("a refused MCP server says how to get it back, and starts when it is connected after the repair", async () => {
  const { tool, until, started, problems, reason, connect } = await printer("project", {
    userFiles: { "vaxon.jsonc": "{" },
    env: { MISTRAL_API_KEY: SECRET.MISTRAL_API_KEY, EXAMPLE_TOKEN: SECRET.EXAMPLE_TOKEN, ...VISIBLE },
  })
  expect(await reason()).toContain("Repair the settings, then connect the server again")
  await connect("printer")
  expect(await reason()).toContain("Repair the settings, then connect the server again")
  expect(started()).toBe(false)

  await Bun.write(path.join(tool.home, ".config/vaxon/vaxon.jsonc"), JSON.stringify({ lean: ON }))
  await until("the repair", async () => ((await problems()).length ? undefined : true))
  for (const [name, file] of [
    ["printer", "mcp.json"],
    ["waiting", "waiting.json"],
  ] as const) {
    await connect(name)
    expect(await read(path.join(tool.project, file))).toEqual({ ...VISIBLE, EXAMPLE_OWN_TOKEN: made("own") })
  }
})

test("turning the switch on in the running tool takes the keys from an MCP server too", async () => {
  const { tool, until, problems } = await printer("user", { env: { EXAMPLE_TOKEN: SECRET.EXAMPLE_TOKEN, ...VISIBLE } })
  const file = path.join(tool.project, "mcp.json")
  // The answer comes once the project is loaded.
  expect(await until("the settings", () => problems().catch(() => undefined))).toEqual([])
  expect(await read(file)).toHaveProperty("EXAMPLE_TOKEN", SECRET.EXAMPLE_TOKEN)
  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  for (const [setting, value] of [
    [["keep_env"], ON.keep_env],
    [["keys", "enabled"], true],
  ]) {
    const input = { target: "user", path: setting, value }
    expect((await tool.api("POST", `/api/rpc/vaxon.lean/set?${at}`, { input })).output.problems).toEqual([])
  }
  const got = await until("the server without the key", async () => {
    const env = await read(file)
    return "EXAMPLE_TOKEN" in env ? undefined : env
  })
  expect(got).toEqual({ ...VISIBLE, EXAMPLE_OWN_TOKEN: made("own") })
  expect(existsSync(path.join(tool.project, "waiting.json"))).toBe(false)
})

test("a broken VAXON_CONFIG_CONTENT is named without its content, and no program starts", async () => {
  const { tool, started, problems, reason } = await printer("user", {
    env: { VAXON_CONFIG_CONTENT: `{ "note": "${SECRET.EXAMPLE_NOTE}"` },
  })
  expect(await reason()).toContain("VAXON_CONFIG_CONTENT cannot be read")
  expect(await problems()).toEqual([expect.stringMatching(/^VAXON_CONFIG_CONTENT: /)])
  expect(started()).toBe(false)

  await tool.end()
  const logs = await Array.fromAsync(new Bun.Glob("**/*.log").scan({ cwd: tool.home, dot: true, absolute: true }))
  const log = (await Promise.all(logs.map((file) => Bun.file(file).text()))).join("\n")
  expect(log).toContain("VAXON_CONFIG_CONTENT: ")
  expect(log).not.toContain(SECRET.EXAMPLE_NOTE)
})

test("a key that stands in the settings reaches neither the log nor the memory model", async () => {
  const provider = FakeProvider.start()
  open.push(provider.stop)
  // No shape of its own, as the keys of several providers.
  const key = "0a1b2c3d4e5f6071".repeat(2)
  const aws = "made/up+value".repeat(3)
  const house = provider.settings(["house-model"])
  provider.script((request) => {
    if (request.body.model === "memory-model") return { text: JSON.stringify({ facts: [] }) }
    if (request.kind === "title") return { text: "Test title" }
    const messages = JSON.stringify(request.body.messages)
    if (messages.includes(key)) return { text: "done" }
    return { tools: [{ name: "execute", input: { code: 'return await tools.read({ path: "found.txt" })' } }] }
  })
  const tool = await TestTool.start({
    files: {
      "found.txt": `the file holds ${key} here\nAWS_SECRET_ACCESS_KEY=${aws}\n`,
      ".vaxon/agents/memory.jsonc": JSON.stringify({
        description: "Reads the session log and proposes facts.",
        mode: "subagent",
        hidden: true,
        model: "test/memory-model",
        tools: [],
        memory: "none",
      }),
    },
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: {
        test: provider.settings(["test-model", "memory-model"], ["test-decision"]),
        house: { ...house, settings: { ...(house.settings as object), apiKey: key } },
      },
      lean: {
        ...ON,
        decision: { chain: ["test/test-decision"] },
        log: { enabled: true },
        memory: { enabled: true },
        agents: { enabled: true },
      },
    },
  })
  open.push(tool.stop)
  await tool.prompt(await tool.createSession({ title: "Keys" }), "read the file")
  const asked = () => provider.requests.filter((request) => request.body.model === "memory-model")
  const end = Date.now() + 20_000
  while (!asked().length && Date.now() < end) await Bun.sleep(50)
  expect(asked().length).toBeGreaterThan(0)
  await tool.end()

  const logs = await Array.fromAsync(
    new Bun.Glob(".lean/sessions/*.jsonl").scan({ cwd: tool.project, dot: true, absolute: true }),
  )
  const log = (await Promise.all(logs.map((file) => Bun.file(file).text()))).join("\n")
  for (const text of [log, JSON.stringify(asked().map((request) => request.body))]) {
    expect(text).toContain("the file holds [removed] here")
    expect(text).not.toContain(key)
    expect(text).not.toContain(aws)
  }
})

const host: Lean.Host = { allowances: () => Effect.succeed([]), changeFiles: () => Effect.succeed([]) }

/** The engine's lists of sign-ins and providers, with one provider and one web search. */
function engine() {
  const calls: string[] = []
  const variables: Record<string, string[]> = { house: ["HOUSE_MODEL"], search: ["HOUSE_SEARCH"] }
  const integrations = {
    list: () => Object.keys(variables).map((id) => ({ id, name: id })),
    method: { list: (id: string) => [{ type: "key" }, { type: "env", names: variables[id]! }] },
  } as unknown as IntegrationEditor
  const providers = {
    list: () => [
      {
        provider: { id: "house", settings: { apiKey: SECRET.HOUSE_COPY }, headers: {} },
        models: new Map([
          [
            "house-model",
            {
              headers: { Authorization: `Bearer ${made("model")}` },
              variants: [{ id: "high", settings: { apiKey: made("variant") } }],
            },
          ],
        ]),
      },
    ],
  } as unknown as ProviderEditor
  const domain = <Editor>(name: string, editor: Editor) => ({
    transform: (callback: (editor: Editor) => void) =>
      Effect.sync(() => {
        calls.push(name)
        callback(editor)
      }),
  })
  const ctx = { integration: domain("integration", integrations), provider: domain("provider", providers) }
  return { calls, ctx: ctx as never }
}

const runtime = (settings: Ref.Ref<unknown>) =>
  LeanRuntime.make({
    folders: { project: "/project", lean: "/project/.lean", data: "/data" },
    sources: Ref.get(settings).pipe(Effect.map((value) => [{ scope: "user" as const, value }])),
    write: () => Effect.void,
    features: LeanFeatures.ALL.filter((feature) => feature.folder === "keys"),
  })

test("a check starts without the keys", () =>
  Effect.gen(function* () {
    const lean = yield* runtime(yield* Ref.make<unknown>(ON))
    yield* lean.run("first", engine().ctx, host)
    const env = yield* lean.environment("check", { ...process.env, ...SECRET, ...VISIBLE })
    const folder = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "lean-keys-")))
    yield* Effect.addFinalizer(() => Effect.promise(() => rm(folder, { recursive: true, force: true })))
    const child = Bun.spawn([process.execPath, PRINT, "check.json"], { env, cwd: folder })
    yield* Effect.promise(() => child.exited)
    const got = yield* Effect.promise(() => read(path.join(folder, "check.json")))
    expect(got).toMatchObject(VISIBLE)
    expect(Object.keys(got).filter((name) => name in SECRET)).toEqual([])
  }).pipe(Effect.scoped, Effect.runPromise))

test("git keeps its own tokens and loses the keys of providers", () =>
  Effect.gen(function* () {
    const lean = yield* runtime(yield* Ref.make<unknown>(ON))
    yield* lean.run("first", engine().ctx, host)
    const stays = { ...VISIBLE, GITHUB_TOKEN: made("git"), HOUSE_SEARCH: "search", EXAMPLE_TOKEN: SECRET.EXAMPLE_TOKEN }
    const gone = {
      MISTRAL_API_KEY: "a",
      HOUSE_MODEL: "b",
      HOUSE_COPY: SECRET.HOUSE_COPY,
      HOUSE_ONE: made("model"),
      HOUSE_HIGH: made("variant"),
    }
    expect(yield* lean.environment("git", { ...stays, ...gone })).toEqual(stays)
    expect(yield* lean.environment("shell", { ...VISIBLE, ...gone })).toEqual(VISIBLE)
  }).pipe(Effect.scoped, Effect.runPromise))

test("nothing is registered while the switch is off, and everything goes with it", () =>
  Effect.gen(function* () {
    const settings = yield* Ref.make<unknown>({ keep_env: ["EXAMPLE_KEPT_TOKEN"] })
    const lean = yield* runtime(settings)
    const { calls, ctx } = engine()
    yield* lean.run("first", ctx, host)
    expect(yield* lean.environment("shell", SECRET)).toEqual(SECRET)
    expect(calls).toEqual([])

    yield* Ref.set(settings, ON)
    yield* lean.refresh
    expect(yield* lean.environment("shell", { ...SECRET, ...VISIBLE })).toEqual(VISIBLE)
    expect(calls).toEqual(["integration", "provider"])
    // A name taken out of keep_env counts for the next command.
    yield* Ref.set(settings, { keys: { enabled: true } })
    yield* lean.refresh
    expect(yield* lean.environment("shell", VISIBLE)).toEqual({ EXAMPLE_PLAIN: "visible" })

    yield* Ref.set(settings, {})
    yield* lean.refresh
    expect(yield* lean.environment("shell", SECRET)).toEqual(SECRET)
  }).pipe(Effect.scoped, Effect.runPromise))

test("keys of the settings are removed from every text while the switch is on", () =>
  Effect.gen(function* () {
    const settings = yield* Ref.make<unknown>(ON)
    const lean = yield* runtime(settings)
    yield* lean.run("first", engine().ctx, host)
    const text = [SECRET.HOUSE_COPY, made("model"), made("variant")].join(" ")
    expect(LeanSecrets.redact(text)).toBe("[removed] [removed] [removed]")
    yield* Ref.set(settings, {})
    yield* lean.refresh
    while (LeanSecrets.redact(text) !== text) yield* Effect.sleep("5 millis")
  }).pipe(Effect.scoped, Effect.runPromise))

test("a removed variable is unset, and the log names it once and without its value", () => {
  const lines: string[] = []
  const logger = Logger.make((options) => void lines.push(JSON.stringify(options.message)))
  return Effect.gen(function* () {
    const services: Partial<Lean.Lean["services"]> = {}
    const { ctx } = engine()
    yield* LeanFeatures.ALL.find((feature) => feature.folder === "keys")!.register({
      ctx,
      settings: () => ({ keep_env: [] }),
      provide: (name: "keys", service: Lean.Lean["services"]["keys"]) =>
        Effect.sync(() => void Object.assign(services, { [name]: service })),
    } as never)
    const env = { EXAMPLE_PLAIN: "visible", EXAMPLE_TOKEN: SECRET.EXAMPLE_TOKEN }
    const cleaned = services.keys!.clean("mcp", env)
    // Present and undefined, for a program that adds this to the environment of its parent.
    expect(Object.entries(cleaned)).toEqual([
      ["EXAMPLE_PLAIN", "visible"],
      ["EXAMPLE_TOKEN", undefined],
    ])
    expect(env.EXAMPLE_TOKEN).toBe(SECRET.EXAMPLE_TOKEN)
    services.keys!.clean("mcp", env)
    services.keys!.clean("shell", { EXAMPLE_PLAIN: "visible" })
    services.keys!.clean("shell", env)
    while (lines.length < 2) yield* Effect.sleep("5 millis")
    yield* Effect.sleep("20 millis")
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain("EXAMPLE_TOKEN")
    expect(lines.join()).not.toContain(SECRET.EXAMPLE_TOKEN)
  }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger])), Effect.runPromise)
})
