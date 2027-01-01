import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, symlink } from "node:fs/promises"
import path from "node:path"
import { LeanMemoryChain } from "../src/memory/store/chain"
import { LeanSqlite } from "../src/sqlite"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

const FACT = "The index is stored in SQLite"
/** The memory without its own agent at work, which would ask questions of its own. */
const QUIET = { enabled: true, triggers: { turn_end: false, every_minutes: 0, before_compaction: false } }
const LEAN = {
  decision: { chain: ["test/test-decision"] },
  agents: { enabled: true },
  ask: { enabled: true },
  log: { enabled: true },
  memory: QUIET,
}

const file = (fields: Record<string, unknown>) => JSON.stringify({ mode: "all", ...fields })
const AGENTS = {
  reader: file({ tools: ["read"], memory: "none" }),
  lister: file({ tools: ["read"], memory: "read" }),
  closed: file({ memory: "none" }),
  asker: file({ tools: ["read", "ask"], memory: "none" }),
  keeper: file({ tools: ["read", "ask"], memory: "read" }),
}

/** The memory with its agent at work after every turn, which proposes a fact of no known category. */
const WRITING = {
  ...LEAN,
  memory: {
    enabled: true,
    triggers: { turn_end: true, min_new_events: 1, every_minutes: 0, before_compaction: false },
  },
}
const WRITER = JSON.stringify({
  description: "Reads the session log and proposes facts.",
  mode: "subagent",
  hidden: true,
  model: "test/memory-model",
  tools: [],
  memory: "none",
})
const REFUSED = "The walrus drinks tea at noon"

async function start(lean: Record<string, unknown> = LEAN, files: Record<string, string> = {}) {
  const queued: { name: string; input: unknown }[] = []
  const provider = FakeProvider.start((request) => {
    if (request.kind === "title") return { text: "Test title" }
    if (request.body.model === "memory-model") {
      const sent = request.body.messages!.map((message) => FakeProvider.textOf(message.content)).join("\n")
      const events = [/\{"id":"([^"]+)","kind":"/.exec(sent)?.[1] ?? "", "no such line"]
      return { text: JSON.stringify({ facts: [{ category: "gossip", text: REFUSED, quote: REFUSED, events }] }) }
    }
    if (request.kind !== "decision") {
      const call = queued.shift()
      return call ? { tools: [call] } : { text: "done" }
    }
    // A part of a text that holds the fact counts most, so that an answer shows it whenever a source hands it over.
    const texts = (request.body as { state?: { texts?: { text: string }[] } }).state?.texts ?? []
    const chances = Object.keys(request.body.questions ?? {}).map((name) => {
      const text = texts[Number(/^text(\d+)\./.exec(name)?.[1]) - 1]?.text
      return [name, text?.includes("stored in SQLite") ? 0.95 : 0.9]
    })
    return { chances: Object.fromEntries(chances) }
  })
  open.push(provider.stop)
  const tool = await TestTool.start({
    files: {
      ...Object.fromEntries(Object.entries(AGENTS).map(([id, text]) => [`.vaxon/agents/${id}.jsonc`, text])),
      ...files,
    },
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: provider.settings(["test-model", "memory-model"], ["test-decision"]) },
      lean,
    },
  })
  open.push(tool.stop)
  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  const end = Date.now() + 20_000
  const ready = async () => {
    const agents = (await tool.api("GET", `/api/agent?${at}`)).data as { id: string }[]
    return agents.some((agent) => agent.id === "keeper")
  }
  while (!(await ready()) && Date.now() < end) await Bun.sleep(100)
  const work = () => provider.requests.filter((request) => request.kind === "work")

  /** One message to a new session of `agent`, or to `existing`, in which the model makes `calls` one after the other. */
  const run = async (
    agent: string,
    calls: (session: string) => Promise<readonly { name: string; input: unknown }[]> | [] = () => [],
    existing?: string,
  ) => {
    const session = existing ?? (await tool.createSession({ title: "Rules", agent }))
    queued.push(...(await calls(session)))
    const seen = work().length
    await tool.prompt(session, "change where the index lives")
    const requests = work().slice(seen)
    const messages = requests.at(-1)!.body.messages!
    return {
      offered: (requests[0]!.body.tools as { function: { name: string } }[]).map((item) => item.function.name),
      user: FakeProvider.textOf(messages.find((message) => message.role === "user")?.content),
      told: messages
        // Of this message only: a session that goes on still holds what it was told before.
        .slice(messages.findLastIndex((message) => message.role === "user") + 1)
        .filter((message) => message.role === "tool")
        .map((message) => FakeProvider.textOf(message.content)),
    }
  }

  const remember = async () => {
    const database = path.join(tool.project, ".lean", "memory.db")
    while (!existsSync(database) && Date.now() < end) {
      await tool.api("POST", `/api/rpc/vaxon.lean/status?${at}`, { input: {} }).catch(() => undefined)
      await Bun.sleep(50)
    }
    const row = {
      id: "fact_index",
      category: "decision",
      text: FACT,
      why: "",
      scope: "project",
      trust: "user",
      session: "ses_1",
      events: '["e1"]',
      quote: FACT,
      files: "[]",
      tags: "[]",
      git_commit: null,
      valid_from: 1,
      replaces: null,
      decision_id: "d",
      created_at: 5,
    }
    const values = { ...row, prev_hash: "", hash: LeanMemoryChain.hash(row, "") }
    const db = LeanSqlite.open(database)
    db.run(
      `INSERT INTO facts (${Object.keys(values).join(", ")}) VALUES (${Object.keys(values)
        .map(() => "?")
        .join(", ")})`,
      ...Object.values(values),
    )
    db.close()
  }
  return { tool, run, remember }
}

const ask = (input: Record<string, unknown>) => ({ name: "ask", input })
const LOOK = [ask({ queries: ["where is the index"], source: "memory" }), ask({ refs: ["fact_index"] })]

test("an agent with a list of tools that does not name ask is not offered it", async () => {
  const { run, remember } = await start()
  await remember()
  // `"memory": "read"` in a file gives the tool `memory` by itself.
  for (const [agent, offered] of [
    ["reader", ["read"]],
    ["lister", ["memory", "read"]],
  ] as const) {
    const got = await run(agent, async () => LOOK)
    expect(got.offered.toSorted()).toEqual([...offered])
    expect(got.told.join("\n")).not.toContain("stored in SQLite")
    expect(got.user).toBe("change where the index lives")
  }
})

for (const agent of ["closed", "asker"])
  test(`the agent ${agent} without memory gets none through ask, by id or in the hint`, async () => {
    const { run, remember } = await start()
    await remember()
    const got = await run(agent, async () => [...LOOK, ask({ queries: ["where is the index"] })])
    expect(got.offered).toContain("ask")
    expect(got.offered).not.toContain("memory")
    expect(got.told).toHaveLength(3)
    expect(got.told[0]).toContain("memory: this agent has no memory")
    expect(got.told[1]).toContain("memory: this agent has no memory")
    expect(got.told.join("\n")).not.toContain("stored in SQLite")
    expect(got.user).toBe("change where the index lives")
  })

test("an agent with memory keeps it through ask and gets the hint", async () => {
  const { run, remember } = await start()
  await remember()
  for (const agent of ["keeper", "build"]) {
    const got = await run(agent, async () => LOOK)
    expect(got.offered).toContain("ask")
    expect(got.told[0]).toContain(FACT)
    expect(got.told[1]).toContain(FACT)
    expect(got.user).toContain("Memory already holds: fact_index")
  }
})

test("memory and ask are offered directly", async () => {
  const on = await (await start()).run("build")
  expect(on.offered).toContain("memory")
  expect(on.offered).toContain("ask")
})

test("neither memory nor ask is offered when its switch is off", async () => {
  const off = await (await start({})).run("build")
  expect(off.offered).not.toContain("memory")
  expect(off.offered).not.toContain("ask")
})

/** A session of `build` in which the memory answered through both of its tools, and which then may lose it. */
async function lookedUp(keeps: boolean) {
  const { tool, run, remember } = await start()
  await remember()
  let session = ""
  const looked = await run("build", async (created) => {
    session = created
    return [{ name: "memory", input: { query: "where is the index" } }, LOOK[0]!]
  })
  expect(looked.told[0]).toContain(FACT)
  expect(looked.told[1]).toContain(FACT)
  if (!keeps)
    await tool.api("PATCH", `/api/session/${session}`, {
      permissions: [{ action: "memory", resource: "*", effect: "deny" }],
    })
  // What a session was told stays visible to it in the log, without a file that could be refused.
  const got = await run("build", async () => [ask({ queries: [`${session} SQLite`], source: "log" })], session)
  expect(got.told).toHaveLength(1)
  return got.told[0]!
}

test("an agent without memory asks the log for a word that only a memory answer holds: not found", async () => {
  const told = await lookedUp(false)
  expect(told).not.toContain("stored in SQLite")
  expect(told).toContain("lines with what the memory said: this agent has no memory")
})

test("an agent with memory finds that word in the log", async () => {
  const told = await lookedUp(true)
  expect(told).toContain("stored in SQLite")
  expect(told).not.toContain("this agent has no memory")
})

test("an agent without memory does not get a fact from the log of a session that looked it up", async () => {
  const { run, remember } = await start()
  await remember()
  let earlier = ""
  const looked = await run("build", async (session) => {
    earlier = session
    return [{ name: "memory", input: { query: "where is the index" } }]
  })
  expect(looked.told[0]).toContain(FACT)
  const got = await run("asker", async () => [ask({ queries: [`${earlier} where is the index`], source: "log" })])
  expect(got.told).toHaveLength(1)
  expect(got.told[0]).not.toContain("stored in SQLite")
  // Not the line of the tool; a decision named `memory_read` holds ids only and stays.
  expect(got.told[0]).not.toMatch(/name: memory$/m)
  expect(got.told[0]).toContain("lines with what the memory said: this agent has no memory")
})

test("a refused proposal leaves its reason and not its text in the log", async () => {
  const { tool, run } = await start(WRITING, { ".vaxon/agents/memory.jsonc": WRITER })
  await run("build", async () => [{ name: "memory", input: { query: "where is the index" } }])
  const refused = async () => {
    const found: Record<string, unknown>[] = []
    for await (const file of new Bun.Glob(".lean/sessions/*.jsonl").scan({ cwd: tool.project, dot: true })) {
      const text = await Bun.file(path.join(tool.project, file)).text()
      found.push(
        ...text
          .split("\n")
          .slice(0, -1)
          .map((line) => JSON.parse(line)),
      )
    }
    return found.filter((line) => line.kind === "memory" && line.reason === "bad_category")
  }
  const end = Date.now() + 15_000
  while (!(await refused()).length && Date.now() < end) await Bun.sleep(100)
  const [line] = await refused()
  expect(line).toMatchObject({ op: "reject", status: "refused", facts: [] })
  expect(JSON.stringify(line)).not.toContain("walrus")
  // Only the ids of lines that are there: what the model says beside them could be the text itself.
  expect(line!.detail).toMatch(/^source: \S+$/)
})

const PUMP = "The pump starts at 7 bar"

test("ask opens the stored output of its own session and nothing else below .lean", async () => {
  const { tool, run } = await start()
  const lean = path.join(tool.project, ".lean")
  const output = path.join(lean, "output")
  await mkdir(path.join(output, "below"), { recursive: true })
  await Bun.write(path.join(lean, "kept.log"), PUMP)
  await Bun.write(path.join(output, "ses_other-msg_1-call_1.log"), PUMP)
  const open = (wanted: string) => ask({ queries: ["at which pressure"], source: "file", path: wanted })
  const got = await run("build", async (session) => {
    const own = `${session}-msg_1-call_1.log`
    const linked = `${session}-msg_1-call_2.log`
    await Bun.write(path.join(output, own), PUMP)
    await Bun.write(path.join(output, "below", own), PUMP)
    await symlink(path.join(lean, "kept.log"), path.join(output, linked))
    return [
      open(path.join(output, own)),
      open(`.lean/output/${own}`),
      open(".lean/output/ses_other-msg_1-call_1.log"),
      open(".lean/output/ses_other-msg_1-call_9.log"),
      open(`.lean/output/${linked}`),
      open(`.lean/output/below/${own}`),
      open(".lean/output/../kept.log"),
      open(".lean/kept.log"),
      open(`.LEAN/output/${own}`),
      open(`.lean/OUTPUT/${own}`),
    ]
  })
  expect(got.told).toHaveLength(10)
  for (const told of got.told.slice(0, 2)) expect(told).toContain(`1: ${PUMP}`)
  for (const told of got.told.slice(2)) expect(told).not.toContain(PUMP)
  // Another session's file is answered like one that is not there.
  expect(got.told[2]!.replace("call_1.log", "call_9.log")).toBe(got.told[3]!)
  expect(got.told[3]).toContain("not there")
})
