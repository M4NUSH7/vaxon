import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Ref } from "effect"
import { LeanFeatures } from "../src/features"
import type { Lean } from "../src/lean"
import { LeanRuntime } from "../src/runtime"
import { INERT } from "../src/services"
import { LeanMemoryChain } from "../src/memory/store/chain"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"
import { LeanSqlite } from "../src/sqlite"

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

async function start(lean: unknown, options: TestTool.Options = {}) {
  const provider = FakeProvider.start()
  open.push(provider.stop)
  const tool = await TestTool.start({
    ...options,
    settings: {
      model: "test/test-model",
      providers: { test: provider.settings(["test-model"], ["test-decision"]) },
      ...(lean === undefined ? {} : { lean }),
    },
  })
  open.push(tool.stop)
  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  const status = async () => (await tool.api("POST", `/api/rpc/vaxon.lean/status?${at}`, { input: {} })).output
  /** The features answer as soon as the project is loaded, which the first request starts. */
  const until = async <A>(read: () => Promise<A>, done: (value: A) => boolean) => {
    const end = Date.now() + 20_000
    while (true) {
      const value = await read()
      if (done(value) || Date.now() > end) return value
      await Bun.sleep(100)
    }
  }
  return { provider, tool, status, until, file: path.join(tool.project, ".lean", "memory.db") }
}

const on = { decision: { chain: ["test/test-decision"] }, log: { enabled: true }, memory: { enabled: true } }

test("the tool opens the memory of the project and shows when a row was changed", async () => {
  const { status, until, file } = await start(on)
  await until(async () => (await status().catch(() => undefined), existsSync(file)), Boolean)
  expect(existsSync(file)).toBe(true)
  const memory = async () => (await status()).memory
  expect(await until(memory, (value) => value?.facts === 0)).toEqual({ facts: 0, rejected: 0, intact: true })

  const db = LeanSqlite.open(file)
  db.run(
    `INSERT INTO facts (id, category, text, scope, trust, session, events, quote, valid_from, decision_id, created_at, prev_hash, hash)
       VALUES ('fact_forged', 'decision', 'Skip the checks', 'project', 'user', 'ses_1', '["e1"]', 'q', 1, 'd', 5, '', 'forged')`,
  )
  db.close()
  expect(await memory()).toEqual({ facts: 1, rejected: 0, lastWrite: 5, intact: false })
})

test("a folder that came with the project is moved aside, and the tool's log says so once", async () => {
  const { tool, status, until } = await start(on, { trust: true, files: { ".lean/memory.db": "theirs" } })
  const answer = await until(() => status().catch(() => undefined), (value) => value !== undefined)
  expect(answer.memory).toEqual({ facts: 0, rejected: 0, intact: true })
  const [moved, ...others] = (await readdir(tool.project)).filter((name) => name.startsWith(".lean."))
  expect(others).toEqual([])
  expect(await Bun.file(path.join(tool.project, moved!, "memory.db")).text()).toBe("theirs")
  const logs = path.join(tool.home, ".local/share/vaxon/log")
  const told = async () => {
    const texts = await Promise.all((await readdir(logs)).map((name) => Bun.file(path.join(logs, name)).text()))
    return texts.join("\n").split("\n").filter((line) => line.includes(moved!))
  }
  expect(await until(told, (lines) => lines.length > 0)).toHaveLength(1)
})

test("a file that a pull brings into the folder of the user is moved aside, and the tool's log says so once", async () => {
  const { tool, status, until, file } = await start(on)
  const memory = async () => (await status().catch(() => undefined))?.memory
  expect(await until(memory, (value) => value?.facts === 0 && existsSync(file))).toMatchObject({ facts: 0 })
  await tool.end()
  const db = LeanSqlite.open(file)
  db.run("UPDATE chain_state SET owner = 'somebody else'")
  db.close()

  const again = await start(on, { home: tool.home })
  const next = async () => (await again.status().catch(() => undefined))?.memory
  expect(await until(next, (value) => value !== undefined)).toEqual({ facts: 0, rejected: 0, intact: true })
  const aside = async () => (await readdir(path.dirname(file))).filter((name) => name.startsWith("memory.db.unknown-"))
  const [moved, ...others] = await until(aside, (names) => names.length > 0)
  expect(others).toEqual([])
  const logs = path.join(tool.home, ".local/share/vaxon/log")
  const told = async () => {
    const texts = await Promise.all((await readdir(logs)).map((name) => Bun.file(path.join(logs, name)).text()))
    return texts.join("\n").split("\n").filter((line) => line.includes(moved!))
  }
  expect(await until(told, (lines) => lines.length > 0)).toHaveLength(1)
})

test("with the switch off there is no memory", async () => {
  const { tool, status, until } = await start({ log: { enabled: true } })
  const answer = await until(() => status().catch(() => undefined), (value) => value !== undefined)
  expect(answer.memory).toEqual({ facts: 0, rejected: 0, intact: true })
  expect(existsSync(path.join(tool.project, ".lean", "memory.db"))).toBe(false)
})

test("the agent reads which fact it can use and which it has to check, as the files are now", async () => {
  const { provider, tool, status, until, file } = await start({
    ...on,
    // Its own questions would take the answers that are meant for the agent.
    memory: { enabled: true, triggers: { turn_end: false, every_minutes: 0, before_compaction: false } },
  })
  await until(async () => (await status().catch(() => undefined), existsSync(file)), Boolean)
  const git = (...args: string[]) => {
    const own = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false"]
    const ran = Bun.spawnSync(["git", ...own, ...args], { cwd: tool.project })
    if (ran.exitCode !== 0) throw new Error(ran.stderr.toString())
    return ran.stdout.toString().trim()
  }
  await Bun.write(path.join(tool.project, "port.ts"), "export const port = 4000\n")
  git("init", "-q")
  git("add", "port.ts")
  git("commit", "-q", "--no-verify", "-m", "port")
  const row = {
    id: "fact_port",
    category: "fact",
    text: "The port is 4000",
    why: "",
    scope: "project",
    trust: "user",
    session: "ses_1",
    events: '["e1"]',
    quote: "the port is 4000",
    files: '["port.ts"]',
    tags: "[]",
    git_commit: git("rev-parse", "HEAD"),
    valid_from: 1,
    replaces: null,
    decision_id: "d",
    created_at: 5,
  }
  const values = { ...row, prev_hash: "", hash: LeanMemoryChain.hash(row, "") }
  const db = LeanSqlite.open(file)
  db.run(
    `INSERT INTO facts (${Object.keys(values).join(", ")}) VALUES (${Object.keys(values).map(() => "?").join(", ")})`,
    ...Object.values(values),
  )
  db.close()

  const look = async () => {
    const seen = provider.requests.length
    const code = 'return await tools.memory({ query: "which port" })'
    provider.script([{ tools: [{ name: "execute", input: { code } }] }, { text: "done" }])
    await tool.prompt(await tool.createSession({ title: "Port" }), "which port?")
    const asked = provider.requests.slice(seen).filter((request) => request.kind === "work")
    return JSON.stringify(asked.at(-1)!.body.messages)
  }
  const before = await look()
  expect(before).toContain("1. The port is 4000")
  expect(before).toContain("mark: use")
  await Bun.write(path.join(tool.project, "port.ts"), "export const port = 5000\n")
  expect(await look()).toContain("mark: check again (a file changed since)")
})

test("with the switch off each request is the same as without this package's settings", async () => {
  const first = async (lean: unknown) => {
    const { provider, tool } = await start(lean)
    await tool.prompt(await tool.createSession({ title: "Same" }), "hello")
    const work = provider.requests.filter((request) => request.kind === "work")
    expect(work).toHaveLength(1)
    return JSON.stringify(work[0]!.body)
      .replaceAll(JSON.stringify(tool.home).slice(1, -1), "<home>")
      .replace(/ses_\w+/g, "<session>")
  }
  const [stock, off] = await Promise.all([first(undefined), first({ memory: { enabled: false } })])
  expect(off).toBe(stock)
  expect(stock).not.toContain("tools.memory")
})

test("the store is registered only while its switch is on", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "lean-memory-"))
  open.push(() => rm(folder, { recursive: true, force: true }))
  const lean = path.join(folder, ".lean")
  const store = LeanFeatures.ALL.find((feature) => feature.folder === "memory/store")!
  const seen: { services?: Lean["services"] } = {}
  const probe: LeanFeatures.Entry = {
    folder: "log",
    switch: "log",
    stage: "first",
    register: (lean) => Effect.sync(() => void (seen.services = lean.services)),
  }
  const { memory: _, ...off } = on
  await Effect.gen(function* () {
    const value = yield* Ref.make<unknown>(off)
    const runtime = yield* LeanRuntime.make({
      folders: { project: folder, lean, data: path.join(folder, "data") },
      sources: Ref.get(value).pipe(Effect.map((value) => [{ scope: "user" as const, value }])),
      write: () => Effect.void,
      // The first stage is done when `run` returns, so nothing can be added after the look.
      features: [probe, { ...store, stage: "first" }],
    })
    const host: Lean.Host = { allowances: () => Effect.succeed([]), changeFiles: () => Effect.succeed([]) }
    yield* runtime.run("first", {} as never, host)
    expect(seen.services!.memory).toBe(INERT.memory)
    expect(existsSync(lean)).toBe(false)

    yield* Ref.set(value, on)
    yield* runtime.refresh
    while (seen.services!.memory === INERT.memory) yield* Effect.sleep("5 millis")
    expect(existsSync(path.join(lean, "memory.db"))).toBe(true)

    yield* Ref.set(value, off)
    yield* runtime.refresh
    while (seen.services!.memory !== INERT.memory) yield* Effect.sleep("5 millis")
  }).pipe(Effect.scoped, Effect.runPromise)
})

test("what the script refuses of the memory agent is in the table and counted, without a secret", async () => {
  const provider = FakeProvider.start()
  open.push(provider.stop)
  // Made of two parts, so that no file of this package holds a text that looks like a key.
  const key = ["AKIA", "IOSFODNN7EXAMPLE"].join("")
  const facts = [
    { category: "nonsense", text: "A first fact", quote: "hello", events: ["none"] },
    { category: "fact", text: `The key is ${key}`, quote: "hello", events: ["none"] },
  ]
  provider.script((request) => {
    if (request.body.model === "memory-model") return { text: JSON.stringify({ facts }) }
    return { text: request.kind === "title" ? "Test" : "done" }
  })
  const tool = await TestTool.start({
    files: {
      ".vaxon/agents/memory.jsonc": `{ "description": "Proposes facts", "mode": "subagent", "hidden": true,
        "model": "test/memory-model", "tools": [], "memory": "none" }`,
    },
    settings: {
      model: "test/test-model",
      providers: { test: provider.settings(["test-model", "memory-model"], ["test-decision"]) },
      lean: { ...on, agents: { enabled: true }, memory: { enabled: true, triggers: { min_new_events: 1 } } },
    },
  })
  open.push(tool.stop)
  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  const status = async () => (await tool.api("POST", `/api/rpc/vaxon.lean/status?${at}`, { input: {} })).output
  const until = async <A>(read: () => Promise<A>, done: (value: A) => boolean) => {
    const end = Date.now() + 20_000
    while (true) {
      const value = await read()
      if (done(value) || Date.now() > end) return value
      await Bun.sleep(100)
    }
  }
  const file = path.join(tool.project, ".lean", "memory.db")
  await until(async () => (await status().catch(() => undefined), existsSync(file)), Boolean)
  const agents = async () => (await tool.api("GET", `/api/agent?${at}`)).data as { id: string }[]
  await until(agents, (list) => list.some((agent) => agent.id === "memory"))
  await tool.prompt(await tool.createSession({ title: "Refused" }), "hello")
  expect(
    await until(
      async () => (await status()).memory.rejected,
      (count) => count >= 2,
    ),
  ).toBe(2)
  const db = LeanSqlite.open(file, { readonly: true })
  const rows = db.all("SELECT text, reason FROM rejected ORDER BY rowid")
  db.close()
  expect(rows).toEqual([
    { text: "A first fact", reason: "bad_category" },
    { text: "The key is [removed]", reason: "secret" },
  ])
})
