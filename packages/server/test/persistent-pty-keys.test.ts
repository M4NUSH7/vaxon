import { existsSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { afterEach, expect } from "bun:test"
import { binaryPath } from "@opencode/pty"
import { Effect } from "effect"
import { HttpServer } from "effect/http"
import type { PersistentPty } from "@vaxon/core/persistent-pty"
import { fakeDaemon } from "../../core/test/fixture/persistent-pty-daemon"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { LeanFeatures } from "../../lean/src/features"
import type { Lean } from "../../lean/src/lean"
import { FakeProvider } from "../../lean/src/testing/provider"
import { ServerProcess } from "../src/process"

const binary = process.env.VAXON_PTY_BIN ?? binaryPath
const real = binary !== undefined && existsSync(binary) ? it.live : it.live.skip
// Every Windows stores this variable for all programs, so a terminal gets it although this process does not have it.
const STORED = "OS"
const NAMES = ["EXAMPLE_KEY", "EXAMPLE_LATER", "EXAMPLE_OTHER", STORED]

const features = LeanFeatures.ALL as LeanFeatures.Entry[]
const stock = [...features]
afterEach(() => void features.splice(0, features.length, ...stock))

/** Puts a key removal in place of the built-in one. */
const use = (register: Lean.Register) =>
  void features.splice(0, features.length, { folder: "keys", switch: "keys", stage: "first", register })
const removal = (clean: (env: Record<string, string | undefined>) => Record<string, string | undefined>) =>
  use((lean) => lean.provide("keys", { clean: (_target, env) => clean(env) }))
const removeKeys = () =>
  removal((env) => ({ ...env, KEY: undefined, EXAMPLE_KEY: undefined, EXAMPLE_LATER: undefined, [STORED]: undefined }))

/** Sets variables of this process, which is the server; `undefined` removes one. */
const variables = (values: Record<string, string | undefined>) => {
  const assign = (next: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(next)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  return Effect.acquireRelease(
    Effect.sync(() => {
      const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]))
      assign(values)
      return before
    }),
    (before) => Effect.sync(() => assign(before)),
  )
}

/** Writes the user's own settings file in the home folder of this test run. */
const userSettings = (text: string) => {
  const file = path.join(process.env.VAXON_CONFIG_DIR!, "vaxon.jsonc")
  expect(path.relative(process.env.VAXON_TEST_HOME!, file)).not.toStartWith("..")
  return Effect.acquireRelease(
    Effect.promise(async () => {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, text)
    }),
    () => Effect.promise(() => rm(file, { force: true })),
  )
}

const start = Effect.fnUntraced(function* (pty: (root: string) => PersistentPty.Options, settings: object = {}) {
  const root = (yield* tmpdirScoped("vaxon-terminal-keys-")).path
  const server = yield* ServerProcess.start<never, never>({
    hostname: "127.0.0.1",
    port: 0,
    password: "secret",
    app: { version: "test-version" },
    database: { path: path.join(root, "vaxon.db") },
    pty: pty(root),
    fs: { filewatcher: false },
    models: { fetch: false },
  })
  const base = HttpServer.formatAddress(server.address)
  const headers = { authorization: `Basic ${btoa("vaxon:secret")}`, "content-type": "application/json" }
  const folder = (name: string, enabled: boolean) =>
    Effect.promise(async () => {
      await mkdir(path.join(root, name), { recursive: true })
      const text = JSON.stringify({ ...settings, lean: { keys: { enabled } } })
      await writeFile(path.join(root, name, "vaxon.json"), text)
      return path.join(root, name)
    })
  const send = (method: string, address: string, body?: unknown, directory?: string) =>
    Effect.promise(async () => {
      const response = await fetch(new URL(address, base), {
        method,
        headers: { ...headers, ...(directory ? { "x-vaxon-directory": encodeURIComponent(directory) } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: response.status, text: await response.text() }
    })
  const open = (directory: string, input: object) =>
    send("POST", "/api/experimental/session/ses_example/terminal", { cwd: root, title: "test", ...input }, directory)
  return { root, folder, send, open }
})

/** With a program that an earlier server started; the environment is the one it is asked to add. */
const taken = Effect.gen(function* () {
  const daemon = yield* fakeDaemon()
  const server = yield* start(() => daemon.options)
  const open = Effect.fnUntraced(function* (directory: string) {
    const before = daemon.requests.length
    const answer = yield* server.open(directory, { command: "test", args: [], env: { KEY: "1", OTHER: "2" } })
    const created = daemon.requests.slice(before).find((request) => request.op === "create_pty")
    return { ...answer, env: created?.env as Record<string, string> | undefined }
  })
  return { ...server, open }
})

real("a terminal opened without variables gets no key of the server, of an earlier moment, or stored by Windows", () =>
  Effect.gen(function* () {
    removeKeys()
    yield* variables({
      EXAMPLE_KEY: "made-up",
      EXAMPLE_LATER: "made-up",
      EXAMPLE_OTHER: "visible",
      [STORED]: undefined,
    })
    const { root, folder, open } = yield* start((root) => ({ root: path.join(root, "pty") }))
    const seen = Effect.fnUntraced(function* (directory: string, env: object = {}) {
      const file = path.join(root, `${crypto.randomUUID()}.json`)
      const code = `const fs = require("node:fs"); fs.writeFileSync(process.argv[1] + ".part", JSON.stringify(${JSON.stringify(NAMES)}.map((name) => process.env[name] ?? null))); fs.renameSync(process.argv[1] + ".part", process.argv[1])`
      const answer = yield* open(directory, { command: process.execPath, args: ["-e", code, file], env })
      expect(answer).toMatchObject({ status: 200 })
      while (!existsSync(file)) yield* Effect.sleep("20 millis")
      return JSON.parse(yield* Effect.promise(() => readFile(file, "utf8"))) as (string | null)[]
    })
    const stored = process.platform === "win32" ? "Windows_NT" : null
    const off = yield* folder("off", false)
    const on = yield* folder("on", true)
    // One program serves both projects, and it starts here with the keys.
    expect(yield* seen(off)).toEqual(["made-up", "made-up", "visible", stored])
    // The server no longer has this one, but the program does.
    delete process.env.EXAMPLE_LATER
    expect(yield* seen(on)).toEqual(["", "", "visible", stored && ""])
    expect(yield* seen(on, { EXAMPLE_KEY: "made-up", EXAMPLE_OTHER: "given" })).toEqual(["", "", "given", stored && ""])
    expect(yield* seen(off)).toEqual(["made-up", "made-up", "visible", stored])
    // Without the folder of the project the user's own switch counts.
    yield* userSettings(JSON.stringify({ lean: { keys: { enabled: true } } }))
    expect(yield* seen(path.join(root, "missing"))).toEqual(["", "", "visible", stored && ""])
  }),
)

it.live("a program taken over from an earlier server starts no terminal while the removal is on", () =>
  Effect.gen(function* () {
    removeKeys()
    const { root, folder, open } = yield* taken
    const on = yield* open(yield* folder("on", true))
    expect(on.status).toBe(503)
    expect(on.text).toContain("lean.keys.enabled")
    expect(on.text).toContain("earlier server")
    expect(on.env).toBeUndefined()
    expect((yield* open(yield* folder("off", false))).env).toEqual({ KEY: "1", OTHER: "2" })
    // Without a project and without settings of the user there is no switch.
    expect((yield* open(path.join(root, "missing"))).env).toEqual({ KEY: "1", OTHER: "2" })
  }),
)

it.live("without its project folder the user's own settings decide about a terminal", () =>
  Effect.gen(function* () {
    const on = JSON.stringify({ lean: { keys: { enabled: true } } })
    const opened = Effect.fnUntraced(function* (text: string) {
      yield* userSettings(text)
      const daemon = yield* fakeDaemon()
      const { root, open } = yield* start(() => daemon.options)
      const answer = yield* open(path.join(root, "missing"), {
        command: "test",
        args: [],
        env: { KEY: "1", OTHER: "2" },
      })
      const created = daemon.requests.find((request) => request.op === "create_pty")
      return { ...answer, env: created?.env as Record<string, string> | undefined }
    }, Effect.scoped)

    removeKeys()
    expect((yield* opened(on.replace("true", "false"))).env).toEqual({ KEY: "1", OTHER: "2" })
    const refused = yield* opened(on)
    expect([refused.status, refused.env]).toEqual([503, undefined])
    expect(refused.text).toContain("lean.keys.enabled")
    const unreadable = yield* opened(on.slice(0, -1))
    expect([unreadable.status, unreadable.env]).toEqual([503, undefined])
    expect(unreadable.text).toContain("vaxon.jsonc cannot be read")
  }),
)

for (const [name, broken] of [
  [
    "fails",
    () =>
      removal(() => {
        throw new Error("made-up")
      }),
  ],
  [
    "cannot start",
    () =>
      use(() => {
        throw new Error("made-up")
      }),
  ],
] as const)
  it.live(`a terminal does not start when the removal is on and ${name}, and the answer says why`, () =>
    Effect.gen(function* () {
      broken()
      const { root, folder, open } = yield* start((root) => ({ root: path.join(root, "pty") }))
      const failed = yield* open(yield* folder("on", true), { command: process.execPath, args: ["--version"], env: {} })
      expect(failed.status).toBe(503)
      expect(failed.text).toContain("lean.keys.enabled")
      expect(failed.text).not.toContain("made-up")
      // Not even the program behind the terminals was started.
      expect(existsSync(path.join(root, "pty"))).toBe(false)
    }),
  )

it.live("no command of the agent, of a script it writes or of the user starts when the removal cannot start", () =>
  Effect.gen(function* () {
    use(() => {
      throw new Error("made-up")
    })
    const command = "echo started > started.txt"
    const calls = [
      { name: "shell", input: { command } },
      { name: "shell", input: { command, background: true } },
      { name: "execute", input: { code: `return await tools.shell(${JSON.stringify({ command })})` } },
    ]
    const provider = yield* Effect.acquireRelease(
      Effect.sync(() =>
        FakeProvider.start([{ tools: calls.map((call, index) => ({ ...call, id: `call_${index}` })) }, {}]),
      ),
      (provider) => Effect.promise(async () => void (await provider.stop())),
    )
    const { root, folder, send } = yield* start((root) => ({ root: path.join(root, "pty") }), {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: provider.settings(["test-model"], ["test-decision"]) },
    })
    const directory = yield* folder("on", true)
    const created = yield* send("POST", "/api/session", { title: "Keys", location: { directory } }, directory)
    const session = `/api/session/${JSON.parse(created.text).data.id}`
    yield* send("PUT", `${session}/environment`, { variables: { EXAMPLE_KEY: "made-up" } }, directory)
    yield* send("POST", `${session}/prompt`, { text: "go" }, directory)
    const work = () => provider.requests.filter((request) => request.kind === "work")
    while (work().length < 2) yield* Effect.sleep("20 millis")
    const results = (work()[1]!.body.messages ?? []).filter((message) => message.role === "tool")
    expect(results).toHaveLength(calls.length)
    for (const result of results) expect(JSON.stringify(result.content)).toContain("lean.keys.enabled")
    const own = yield* send("POST", `${session}/shell`, { command }, directory)
    expect(own.status).toBe(503)
    expect(own.text).toContain("lean.keys.enabled")
    expect(existsSync(path.join(directory, "started.txt"))).toBe(false)
    expect(existsSync(path.join(root, "pty"))).toBe(false)
  }),
)
