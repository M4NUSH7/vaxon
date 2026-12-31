import { afterEach, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { LeanFeatures } from "../src/features"
import { LeanFolder } from "../src/folder"
import { LeanLines } from "../src/lines"
import { LeanLogStore } from "../src/log/store"
import { CHECKS } from "../src/origin"
import { LeanRuntime } from "../src/runtime"
import { DEFAULTS } from "../src/settings"
import { LeanSql } from "../src/sql"
import { LeanSqlite } from "../src/sqlite"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"

const open: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

const KEY = "sk-madeup0123456789abcdefghij"

async function start(
  lean: unknown,
  options: TestTool.Options = {},
  effect = "allow",
  /** Keys that stand in the settings, one provider each. */
  keys: readonly string[] = [],
) {
  const provider = FakeProvider.start()
  open.push(provider.stop)
  const tool = await TestTool.start({
    ...options,
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect }],
      providers: {
        test: provider.settings(["test-model"]),
        ...Object.fromEntries(
          keys.map((apiKey, index) => {
            const house = provider.settings(["house-model"])
            return [`house${index}`, { ...house, settings: { ...(house.settings as object), apiKey } }]
          }),
        ),
      },
      ...(lean === undefined ? {} : { lean }),
    },
  })
  open.push(tool.stop)
  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  const rpc = async (method: string, input: unknown) =>
    (await tool.api("POST", `/api/rpc/vaxon.lean/${method}?${at}`, { input })).output
  // The features answer as soon as the project is loaded, which the first request starts.
  await until(() => rpc("settings", {}).catch(() => undefined), Boolean)
  return { provider, tool, rpc }
}

/** Waits for a state; the time limit of the test ends a wait that never comes true. */
async function until<A>(read: () => Promise<A>, done: (value: A) => boolean) {
  while (true) {
    const value = await read()
    if (done(value)) return value
    await Bun.sleep(50)
  }
}

/** The last state of each action of every session file. */
async function logged(project: string): Promise<LeanLines.Line[]> {
  const folder = path.join(project, ".lean/sessions")
  if (!existsSync(folder)) return []
  const lines = new Map<string, LeanLines.Line>()
  for (const name of await readdir(folder)) {
    const text = await readFile(path.join(folder, name), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    // A session's file gets its final name with the title, so a listed name can be gone: then the folder is read again.
    if (text === undefined) return logged(project)
    for (const row of text.split("\n").filter(Boolean)) {
      const line = Option.getOrThrow(LeanLines.decode(row))
      lines.set(`${line.session}/${line.id}`, line)
    }
  }
  return [...lines.values()].toSorted((left, right) => left.seq - right.seq)
}

const stops = (count: number) => (lines: LeanLines.Line[]) =>
  lines.filter((line) => line.kind === "stop").length >= count
const of = <K extends LeanLines.Kind>(lines: readonly LeanLines.Line[], kind: K) =>
  lines.filter((line): line is LeanLines.Of<K> => line.kind === kind)

const writing = (content: string) => [
  { tools: [{ name: "write", input: { path: "note.txt", content } }] },
  { text: "written" },
]

for (const [state, keys] of [
  ["off", undefined],
  ["on", { enabled: true }],
] as const)
  test(`a key that stands in the settings stays out of the log with key removal ${state}`, async () => {
    // No shape of its own, so that only its value in the settings can tell.
    const key = "0a1b2c3d4e5f6071".repeat(2)
    const { provider, tool } = await start(
      { log: { enabled: true }, ...(keys && { keys }) },
      { files: { "found.txt": `the file holds ${key} here\n` } },
      "allow",
      // The second is too short to be told from an ordinary word.
      [key, "file"],
    )
    provider.script([{ tools: [{ name: "read", input: { path: "found.txt" } }] }, { text: "read" }])
    await tool.prompt(await tool.createSession(), "read the file")
    await until(() => logged(tool.project), stops(1))
    await tool.end()

    const folder = path.join(tool.project, ".lean/sessions")
    const names = await readdir(folder)
    const log = (await Promise.all(names.map((name) => readFile(path.join(folder, name), "utf8")))).join("\n")
    expect(log).toContain("the file holds [removed] here")
    expect(log).not.toContain(key)
  })

test("with the log off no key of the settings is read", () =>
  Effect.gen(function* () {
    const calls: string[] = []
    const ctx = { provider: { transform: () => Effect.sync(() => void calls.push("provider")) } }
    const lean = yield* LeanRuntime.make({
      folders: { project: "/project", lean: "/project/.lean", data: "/data" },
      sources: Effect.succeed([{ scope: "user", value: {} }]),
      write: () => Effect.void,
      features: [{ ...LeanFeatures.ALL.find((item) => item.folder === "log")!, stage: "first" }],
    })
    yield* lean.run("first", ctx as never, {
      allowances: () => Effect.succeed([]),
      changeFiles: () => Effect.succeed([]),
    })
    expect(calls).toEqual([])
  }).pipe(Effect.scoped, Effect.runPromise))

test("with the log off nothing is written", async () => {
  const { provider, tool } = await start(undefined)
  provider.script(writing("hello"))
  await tool.prompt(await tool.createSession(), "write a note")
  expect(existsSync(path.join(tool.project, ".lean"))).toBe(false)
})

test("a project with a `.lean` that is not the user's says in the problems that it was moved aside", async () => {
  // An id that the user's data does not hold.
  const files = { ".lean/id": "00000000-0000-4000-8000-000000000000", ".lean/memory.db": "of somebody else" }
  const { rpc } = await start({ log: { enabled: true } }, { files })
  const problems: string[] = await until(
    async () => (await rpc("settings", {})).problems,
    (list: string[]) => list.length > 0,
  )
  expect(problems).toHaveLength(1)
  expect(problems[0]).toContain("was not made by this tool for you")
  expect(problems[0]).toContain(".lean.unknown-")
})

test("a turn is logged with starts and ends, without secrets, and its index can be rebuilt", async () => {
  const { provider, tool } = await start({ log: { enabled: true } }, { files: { ".gitignore": "keep\n" } })
  provider.script(writing(`api_key = ${KEY}`))
  const session = await tool.createSession()
  await tool.prompt(session, `store this: ${KEY}`)
  const lines = await until(() => logged(tool.project), stops(1))

  const [name] = await readdir(path.join(tool.project, ".lean/sessions"))
  expect(name).toMatch(/^\d{4}-\d{2}-\d{2}-.+\.jsonl$/)
  expect(await readFile(path.join(tool.project, ".lean/.gitignore"), "utf8")).toBe("*\n")
  expect(await readFile(path.join(tool.project, ".gitignore"), "utf8")).toBe("keep\n")
  const raw = await readFile(path.join(tool.project, ".lean/sessions", name!), "utf8")
  expect(raw).not.toContain(KEY)

  const [written] = of(lines, "tool")
  expect(written).toMatchObject({ name: "write", status: "ok", session })
  expect(written!.input).toContain("[removed]")
  expect(written!.took).toBeNumber()
  const rows = raw.split("\n").filter((row) => row.includes(`"id":"${written!.id}"`))
  expect(rows.map((row) => JSON.parse(row).status)).toEqual(["running", "ok"])

  const models = of(lines, "model").filter((line) => line.purpose === "work")
  expect(models).toHaveLength(2)
  expect(models[0]).toMatchObject({ status: "ok", model: "test/test-model", tokens: { input: 10, output: 1 } })
  expect(models[0]!.requestHash).toBeString()
  expect(of(lines, "stop")[0]).toMatchObject({ reason: "done", task: 1 })
  expect(of(lines, "system").find((line) => line.event === "start")).toMatchObject({ harness: expect.any(String) })
  // A prompt of the plain API has no mark of a prompt box, so it is nobody's words.
  expect(of(lines, "user")).toEqual([])

  await until(
    () => logged(tool.project),
    (all) => of(all, "model").some((line) => line.purpose === "title" && line.status === "ok"),
  )
  await tool.end()
  const folder = path.join(tool.project, ".lean")
  const folders = { project: tool.project, lean: folder, data: path.join(tool.home, ".local/share/vaxon") }
  const own = LeanFolder.make({ folders, settings: () => DEFAULTS }, () => {})
  const before = LeanLogStore.make({ folder: own, warn: () => {} })
  const listed = before.sessions()
  before.close()
  expect(listed).toMatchObject([{ id: session, file: `sessions/${name}`, tokens: 22, failures: 0 }])
  await rm(path.join(folder, "index.db"))
  const after = LeanLogStore.make({ folder: own, warn: () => {} })
  open.push(after.close)
  expect(after.sessions()).toEqual(listed)
})

test("a title that arrives after the end of the turn is logged as ok and counts no failure", async () => {
  const { provider, tool } = await start({ log: { enabled: true } })
  provider.script(async (request) => {
    if (request.kind !== "title") return { text: "done" }
    await until(() => logged(tool.project), stops(1))
    return { text: "Late title" }
  })
  const session = await tool.createSession()
  await tool.prompt(session, "hello")
  await until(
    () => logged(tool.project),
    (all) => of(all, "system").some((line) => line.event === "start" && line.name === "Late title"),
  )
  // Events are taken one after another, so a second turn that has ended means the title is fully logged.
  await tool.prompt(session, "again")
  const lines = await until(() => logged(tool.project), stops(2))

  expect(of(lines, "model").filter((line) => line.purpose === "title")).toMatchObject([{ status: "ok" }])
  await tool.end()
  const folder = path.join(tool.project, ".lean")
  const folders = { project: tool.project, lean: folder, data: path.join(tool.home, ".local/share/vaxon") }
  const store = LeanLogStore.make({
    folder: LeanFolder.make({ folders, settings: () => DEFAULTS }, () => {}),
    warn: () => {},
  })
  open.push(store.close)
  expect(store.sessions()).toMatchObject([{ id: session, failures: 0 }])
})

test("the settings in a session file name their variables, never what those stand for", async () => {
  const deny = (...names: string[]) => ({
    log: { enabled: true },
    router: { deny: ["{env:LEAN_TEST_PLAIN}", ...names] },
  })
  const { provider, tool, rpc } = await start(deny(), { env: { LEAN_TEST_PLAIN: "value-of-a-plain-name" } })
  provider.script([{ text: "done" }])
  await tool.prompt(await tool.createSession(), "hello")
  await until(() => logged(tool.project), stops(1))
  const answer = await rpc("set", {
    target: "user",
    path: ["router", "deny"],
    value: ["{env:LEAN_TEST_PLAIN}", "test/other"],
  })
  expect(answer.problems).toEqual([])
  const system = await until(
    async () => of(await logged(tool.project), "system"),
    (lines) => lines.some((line) => line.name === "config"),
  )
  for (const line of system.filter((line) => line.settings))
    expect(JSON.stringify(line.settings)).toContain("{env:LEAN_TEST_PLAIN}")
  expect(JSON.stringify(await logged(tool.project))).not.toContain("value-of-a-plain-name")
})

test("the files of a turn are logged at each step that changes new ones, as one line per turn", async () => {
  const git = { ".git/HEAD": "ref: refs/heads/main\n", ".git/objects/.keep": "", ".git/refs/.keep": "" }
  const { provider, tool } = await start({ log: { enabled: true } }, { files: git })
  const put = (file: string, content: string) => ({ tools: [{ name: "write", input: { path: file, content } }] })
  const answers = [put("b.txt", "1"), put("a.txt", "1"), put("a.txt", "2"), { text: "done" }]
  const during: (readonly string[] | undefined)[][] = []
  const changed = (lines: LeanLines.Line[]) => of(lines, "system").filter((line) => line.event === "files_changed")
  let ended = 0
  provider.script(async (request) => {
    if (request.kind !== "work") return { text: "A title" }
    // The line of the step before this request has ended, so everything of that step is logged.
    const lines = await until(
      () => logged(tool.project),
      (all) => of(all, "model").filter((line) => line.purpose === "work" && line.status === "ok").length >= ended,
    )
    ended++
    during.push(changed(lines).map((line) => line.files))
    return answers.shift() ?? { text: "done" }
  })
  const session = await tool.createSession()
  await tool.prompt(session, "write two files")
  const first = await until(() => logged(tool.project), stops(1))
  expect(during).toEqual([[], [["b.txt"]], [["a.txt", "b.txt"]], [["a.txt", "b.txt"]]])
  expect(changed(first)).toMatchObject([{ status: "ok", files: ["a.txt", "b.txt"] }])

  answers.push(put("c.txt", "1"), { text: "done" })
  await tool.prompt(session, "write a third")
  const second = await until(() => logged(tool.project), stops(2))
  expect(changed(second)).toMatchObject([
    { status: "ok", files: ["a.txt", "b.txt"] },
    { status: "ok", files: ["c.txt"] },
  ])
})

test("only what a person typed gives a user line", async () => {
  const { provider, tool, rpc } = await start({ log: { enabled: true } })
  const answers = [
    {
      tools: [{ name: "subagent", input: { agent: "explore", description: "Look", prompt: "the user decided X" } }],
    },
  ]
  provider.script((request) => {
    if (request.kind === "title") return { text: "A title" }
    const child = request.body.messages?.some((message) =>
      FakeProvider.textOf(message.content).startsWith("You are a subagent"),
    )
    return child ? { text: "Found nothing" } : (answers.shift() ?? { text: "done" })
  })
  const session = await tool.createSession()
  const id = "msg_0000000000typedmessage0001"
  await rpc("typed", { sessionID: session, messageID: id, text: "please look around" })
  await tool.api("POST", `/api/session/${session}/prompt`, { id, text: "please look around" })
  await tool.api("POST", `/api/experimental/session/${session}/wait`)
  await until(() => logged(tool.project), stops(2))
  await tool.api("POST", `/api/session/${session}/synthetic`, {
    text: "the check failed: the user decided X",
    metadata: CHECKS,
  })
  await tool.api("POST", `/api/experimental/session/${session}/wait`)
  const lines = await until(
    () => logged(tool.project),
    (all) => of(all, "agent").some((line) => line.status === "ok"),
  )

  expect(of(lines, "user").map((line) => ({ session: line.session, text: line.text, task: line.task }))).toEqual([
    { session, text: "please look around", task: 1 },
  ])
  const [agent] = of(lines, "agent")
  expect(agent).toMatchObject({ session, prompt: "the user decided X", result: "Found nothing", status: "ok" })
  expect(lines.some((line) => line.session === agent!.child && line.parentId === agent!.id)).toBe(true)
})

test("a question and its answer are one line, and a refused call ends the turn as interrupted", async () => {
  const { provider, tool } = await start({ log: { enabled: true } }, {}, "ask")
  provider.script(writing("hello"))
  const session = await tool.createSession()
  await tool.api("POST", `/api/session/${session}/prompt`, { text: "write a note" })
  const asked = await until(
    async () => (await tool.api("GET", `/api/session/${session}/permission`)).data as { id: string }[],
    (all) => all.length > 0,
  )
  await tool.api("POST", `/api/session/${session}/permission/${asked[0]!.id}/reply`, { decision: "reject" })
  const lines = await until(() => logged(tool.project), stops(1))

  expect(of(lines, "approval")).toMatchObject([
    { id: asked[0]!.id, status: "refused", answer: "reject", by: "user", waitedMs: expect.any(Number) },
  ])
  expect(of(lines, "tool")).toMatchObject([{ status: "refused" }])
  expect(of(lines, "stop")).toMatchObject([{ reason: "interrupted" }])
  // The title is its own call beside the turn.
  expect(lines.filter((line) => line.status === "running" && line.name !== "title")).toEqual([])
})

test("a failed turn is logged as an error", async () => {
  const { provider, tool } = await start({ log: { enabled: true } })
  provider.script((request) => (request.kind === "title" ? { text: "A title" } : { status: 400, text: "no" }))
  await tool.prompt(await tool.createSession(), "go")
  const lines = await until(() => logged(tool.project), stops(1))
  expect(of(lines, "stop")).toMatchObject([{ reason: "error", status: "failed" }])
  expect(of(lines, "model").find((line) => line.purpose === "work")).toMatchObject({ status: "failed" })
})

test("a log that cannot be written does not stop the session", async () => {
  const { provider, tool } = await start({ log: { enabled: true } })
  // A file where the folder of the sessions belongs makes every write fail.
  await mkdir(path.join(tool.project, ".lean"))
  await writeFile(path.join(tool.project, ".lean/sessions"), "in the way")
  provider.script(writing("hello"))
  await tool.prompt(await tool.createSession(), "write a note")
  expect(await readFile(path.join(tool.project, "note.txt"), "utf8")).toBe("hello")
  expect(await readFile(path.join(tool.project, ".lean/sessions"), "utf8")).toBe("in the way")
})

test("a folder and a subfolder of one project keep one index, also when old sessions are removed", async () => {
  const git = { ".git/HEAD": "ref: refs/heads/main\n", ".git/objects/.keep": "", ".git/refs/.keep": "" }
  const { provider, tool } = await start({ log: { enabled: true, keep: 2 } }, { files: { ...git, "sub/a.txt": "a" } })
  provider.script((request) => ({ text: request.kind === "title" ? "A title" : "done" }))
  const root = await tool.createSession()
  await tool.prompt(root, "one")
  await until(() => logged(tool.project), stops(1))
  const old = path.join(tool.project, ".lean/sessions/2020-01-01-old.jsonl")
  await writeFile(old, "")
  await utimes(old, new Date(0), new Date(0))
  const sub = await tool.createSession({ location: { directory: path.join(tool.project, "sub") } })
  await tool.prompt(sub, "two")
  await until(
    async () => existsSync(old),
    (there) => !there,
  )
  const after = await tool.createSession()
  await tool.prompt(after, "three")
  await until(() => logged(tool.project), stops(3))
  await tool.end()
  const index = LeanSqlite.open(path.join(tool.project, ".lean/index.db"))
  open.push(index.close)
  expect(
    index
      .all("SELECT id FROM sessions")
      .map((row) => row.id)
      .toSorted(),
  ).toEqual([root, sub, after].toSorted())
})

const indexed = (project: string) => {
  const warnings: string[] = []
  const folders = { project, lean: path.join(project, ".lean"), data: path.join(project, ".data") }
  const settings = () => ({ ...DEFAULTS, trust: { enabled: false } })
  const folder = LeanFolder.make({ folders, settings }, (line) => warnings.push(line))
  const store = LeanLogStore.make({ folder, warn: (message) => warnings.push(message) })
  open.push(store.close)
  return { store, folder, warnings }
}

test("the list of sessions names who started a subagent, and which agent a session is of", async () => {
  const decider = { type: "decision", package: "@vaxon/ai/providers/openai-compatible/decisions" }
  const models = { providers: { test: { models: { "test-decision": decider } } } }
  const lean = {
    log: { enabled: true },
    memory: { enabled: true, triggers: { min_new_events: 1 } },
    agents: { enabled: true },
    decision: { chain: ["test/test-decision"] },
  }
  const { provider, tool } = await start(lean, { files: { "vaxon.json": JSON.stringify(models) } })
  const answers = [
    { tools: [{ name: "subagent", input: { agent: "explore", description: "Look", prompt: "look around" } }] },
  ]
  provider.script((request) => {
    if (request.kind === "title") return { text: "A title" }
    if (request.kind === "decision") return {}
    const said = JSON.stringify(request.body.messages)
    if (said.includes("You are a subagent")) return { text: "Found nothing" }
    return answers.shift() ?? { text: "done" }
  })
  const session = await tool.createSession()
  await tool.prompt(session, "please look around")
  // Read beside the tool, as another reader of the index would.
  const rows = async () => {
    const file = path.join(tool.project, ".lean/index.db")
    if (!existsSync(file)) return []
    const database = LeanSqlite.open(file, { readonly: true })
    const found = database.all("SELECT * FROM sessions")
    database.close()
    return found
  }
  const listed = await until(rows, (all) => all.length >= 3)

  expect(listed.find((item) => item.id === session)).toMatchObject({ parent: null, agent: "main" })
  expect(listed.filter((item) => item.parent === session).map((item) => item.agent)).toEqual(["explore"])
  expect(listed.filter((item) => item.agent === "memory").map((item) => item.parent)).toContain(null)
})

test("an index from before sessions had parents is read and written without an error", async () => {
  const { tool } = await start(undefined)
  const { store, folder, warnings } = indexed(tool.project)
  folder.prepare("sessions")
  const database = LeanSqlite.open(folder.database("index.db"))
  database.exec(LeanSql.INDEX)
  database.run(
    "INSERT INTO sessions (id, file, title, started_at, config_hash, harness) VALUES (?, ?, ?, ?, ?, ?)",
    "ses_old",
    "sessions/old.jsonl",
    "Old",
    1,
    "c",
    "h",
  )
  database.close()

  expect(store.sessions()).toMatchObject([{ id: "ses_old", title: "Old" }])
  expect(store.sessions()[0]).not.toHaveProperty("parent")
  expect(store.sessions()[0]).not.toHaveProperty("agent")
  const base = { session: "ses_new", agent: "explore", kind: "system", event: "start", status: "ok" } as const
  store.write({ ...base, name: "New", detail: "ses_old" })
  expect(store.sessions().at(-1)).toMatchObject({ id: "ses_new", parent: "ses_old", agent: "explore" })
  expect(warnings).toEqual([])
})
