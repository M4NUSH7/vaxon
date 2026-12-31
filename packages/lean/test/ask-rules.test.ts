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

async function start(lean: Record<string, unknown> = LEAN) {
  const queued: { name: string; input: unknown }[] = []
  const provider = FakeProvider.start((request) => {
    if (request.kind === "title") return { text: "Test title" }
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
    files: Object.fromEntries(Object.entries(AGENTS).map(([id, text]) => [`.vaxon/agents/${id}.jsonc`, text])),
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: provider.settings(["test-model"], ["test-decision"]) },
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

  /** One message to a new session of `agent`, in which the model makes `calls` one after the other. */
  const run = async (
    agent: string,
    calls: (session: string) => Promise<readonly { name: string; input: unknown }[]> | [] = () => [],
  ) => {
    const session = await tool.createSession({ title: "Rules", agent })
    queued.push(...(await calls(session)))
    const seen = work().length
    await tool.prompt(session, "change where the index lives")
    const requests = work().slice(seen)
    const messages = requests.at(-1)!.body.messages!
    return {
      offered: (requests[0]!.body.tools as { function: { name: string } }[]).map((item) => item.function.name),
      user: FakeProvider.textOf(messages.find((message) => message.role === "user")?.content),
      told: messages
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

test("memory and ask are offered directly, and neither when its switch is off", async () => {
  const on = await (await start()).run("build")
  expect(on.offered).toContain("memory")
  expect(on.offered).toContain("ask")
  const off = await (await start({})).run("build")
  expect(off.offered).not.toContain("memory")
  expect(off.offered).not.toContain("ask")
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
  expect(got.told[0]).toContain("name: memory")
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
