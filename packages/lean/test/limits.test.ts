import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"

const open: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

/** The provider the engine names for a subscription. */
const GO = "opencode-go"

/** The fake model costs 1 USD for every 1000 input tokens, so an answer says what it spends. */
const spend = (dollars: number) => ({ usage: { input: dollars * 1000, output: 0 } })
const read = { name: "read", input: { path: "notes.txt" } }
const write = { name: "write", input: { path: "after.txt", content: "written after the report" } }

async function start(
  limits: unknown,
  options: TestTool.Options = {},
  more: Record<string, unknown> = {},
  { id = "test", priced = true } = {},
) {
  const provider = FakeProvider.start()
  open.push(provider.stop)
  const folder = await mkdtemp(path.join(os.tmpdir(), "vaxon-limits-"))
  open.push(() => rm(folder, { recursive: true, force: true }))
  const file = path.join(folder, "lines.jsonl")
  const settings = provider.settings() as { models: Record<string, Record<string, unknown>> }
  if (priced) settings.models["test-model"]!.cost = { input: 1000, output: 0 }
  else delete settings.models["test-model"]!.cost
  const tool = await TestTool.start({
    ...options,
    settings: {
      model: `${id}/test-model`,
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { [GO]: settings, [id]: settings },
      lean: { log: { enabled: true }, limits, ...more },
    },
    files: { "notes.txt": "first line\n", ...options.files },
    env: { VAXON_FLAGS: "-full_codemode", LEAN_TEST_LINES: file, ...options.env },
    preload: options.preload ?? path.join(import.meta.dir, "fixture/limits/log.ts"),
  })
  open.push(tool.stop)
  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  const rpc = async (method: string, input: unknown) =>
    (await tool.api("POST", `/api/rpc/vaxon.lean/${method}?${at}`, { input })).output
  await until(() => rpc("settings", {}).catch(() => undefined), Boolean)
  const kept = async (): Promise<any[]> => {
    const text = await readFile(file, "utf8").catch(() => "")
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  }
  const registered = async () => (await kept()).some((line) => line.kind === "registered")
  const stops = async (): Promise<any[]> => {
    const lines = await kept()
    // The same id a second time completes that line, as in the log itself.
    return [...new Map(lines.filter((line) => line.kind === "stop").map((line) => [line.id, line])).values()]
  }
  const notes = async () =>
    (await kept()).filter((line) => line.kind === "system" && line.name === "limit").map((line) => line.detail)
  const work = () => provider.requests.filter((request) => request.kind === "work")
  const session = (title: string) => tool.createSession({ title })
  return { provider, tool, rpc, registered, stops, notes, work, session, kept }
}

async function until<A>(read: () => Promise<A>, done: (value: A) => boolean) {
  const end = Date.now() + 20_000
  while (true) {
    const value = await read()
    if (done(value) || Date.now() > end) return value
    await Bun.sleep(50)
  }
}

const sent = (request: FakeProvider.Request | undefined) => JSON.stringify(request?.body.messages)
const REACHED = "Limit reached"
const roomy = { minutes: 60, dollars: 100 }

test("with the switch off nothing is registered, and spending more than a limit changes nothing", async () => {
  const off = { enabled: false, session: { minutes: 60, dollars: 1 }, agent: { minutes: 60, dollars: 1 } }
  const { provider, tool, rpc, registered, stops, work, session } = await start(off)
  provider.script([{ tools: [read], ...spend(2) }, { tools: [write] }, { text: "done" }])
  await tool.prompt(await session("Off"), "go")
  expect(work()).toHaveLength(3)
  expect(work().map(sent).join()).not.toContain(REACHED)
  expect(existsSync(path.join(tool.project, "after.txt"))).toBe(true)
  expect(await stops()).toEqual([])
  expect(await registered()).toBe(false)
  // The service of the limits is not there either, so nothing counts the money.
  expect((await rpc("status", {})).spentUsd).toBe(0)
})

test("a session at its money limit gives one last report without tools and then stops", async () => {
  const limits = { enabled: true, session: { minutes: 60, dollars: 1 }, agent: roomy }
  const { provider, tool, rpc, registered, stops, work, session } = await start(limits)
  expect(await registered()).toBe(true)
  // The report asks for a tool as well: it must not run and no third request may follow.
  provider.script([{ tools: [read], ...spend(2) }, { text: "Report", tools: [write] }, { text: "one too many" }])
  const id = await session("Money")
  await tool.prompt(id, "go")
  expect(work()).toHaveLength(2)
  expect(sent(work()[0])).not.toContain(REACHED)
  expect(sent(work()[1])).toContain(`${REACHED}: session money, limit 1.00 USD`)
  expect(existsSync(path.join(tool.project, "after.txt"))).toBe(false)
  const lines = await until(stops, (items) => items.length > 0)
  expect(lines).toMatchObject([
    { session: id, reason: "limit", limit: "session: 1.00 USD", used: expect.stringMatching(/^2\.0\d USD$/) },
  ])

  await tool.prompt(id, "go on")
  expect(work()).toHaveLength(2)
  expect((await rpc("status", { sessionID: id })).spentUsd).toBeGreaterThanOrEqual(2)

  expect(await rpc("set", { target: "user", path: ["limits", "session", "dollars"], value: 50 })).toEqual({
    problems: [],
  })
  await tool.prompt(id, "and now")
  expect(work().length).toBeGreaterThan(2)
})

const START = "delegate this"
const isParent = (request: FakeProvider.Request) =>
  (request.body.messages ?? []).some((item) => item.role === "user" && JSON.stringify(item.content).includes(START))

/** Subagents run in the background, so the requests of both come in any order: each side has its own answers. */
function family(parent: FakeProvider.Answer[], child: FakeProvider.Answer[]): FakeProvider.Script {
  return (request) => {
    if (request.kind !== "work") return { text: "Test title" }
    return (isParent(request) ? parent : child).shift() ?? { text: "done" }
  }
}

/** The parent starts one subagent and ends its turn; the subagent spends and reports, which wakes the parent. */
const delegate = (agent: string, dollars: number) =>
  family(
    [
      { tools: [{ name: "subagent", input: { agent, description: "Look", prompt: "Look around" } }] },
      { text: "Started" },
      { text: "Parent answer" },
    ],
    // Late enough for the parent to end its turn before any money is spent.
    [{ tools: [read], ...spend(dollars), delayMs: 1500 }, { text: "Child report" }],
  )

/** Waits for the requests of the parent and of its subagent. */
async function both(work: () => FakeProvider.Request[]) {
  const all = await until(
    async () => work(),
    (items) => items.length >= 5,
  )
  expect(all).toHaveLength(5)
  return { parent: all.filter(isParent), child: all.filter((request) => !isParent(request)) }
}

test("a subagent at its own limit reports to its parent, which goes on", async () => {
  const limits = { enabled: true, session: roomy, agent: { minutes: 60, dollars: 1 } }
  const { provider, tool, stops, work, session } = await start(limits)
  provider.script(delegate("general", 2))
  const id = await session("Child")
  await tool.prompt(id, START)
  const { parent, child } = await both(work)
  expect(sent(child[1])).toContain(`${REACHED}: agent money, limit 1.00 USD`)
  expect(sent(parent[2])).toContain("Child report")
  expect(sent(parent[2])).not.toContain(REACHED)
  const lines = await until(stops, (items) => items.length > 0)
  expect(lines).toMatchObject([{ parentId: id, agent: "general", limit: "agent: 1.00 USD" }])
})

test("what a subagent spends counts for its session", async () => {
  const limits = { enabled: true, session: { minutes: 60, dollars: 1 }, agent: roomy }
  const { provider, tool, rpc, stops, work, session } = await start(limits)
  provider.script(delegate("general", 2))
  const id = await session("Tree")
  await tool.prompt(id, START)
  const { parent, child } = await both(work)
  expect(sent(child[1])).toContain(`${REACHED}: session money`)
  expect(sent(parent[2])).toContain(`${REACHED}: session money`)
  const lines = await until(stops, (items) => items.length > 1)
  expect(lines.map((line) => line.limit)).toEqual(["session: 1.00 USD", "session: 1.00 USD"])
  expect(lines.map((line) => line.session)).toContain(id)
  expect((await rpc("status", { sessionID: id })).spentUsd).toBeGreaterThanOrEqual(2)
})

test("the limits of an agent's own file count for it", async () => {
  const limits = { enabled: true, session: roomy, agent: roomy }
  const files = { ".vaxon/agents/worker.jsonc": '{ "mode": "subagent", "limits": { "dollars": 0.5 } }' }
  const { provider, tool, stops, work, session } = await start(limits, { files }, { agents: { enabled: true } })
  provider.script(delegate("worker", 0.75))
  await tool.prompt(await session("File"), START)
  const { child } = await both(work)
  expect(sent(child[1])).toContain(`${REACHED}: agent money, limit 0.50 USD`)
  expect(await until(stops, (items) => items.length > 0)).toMatchObject([{ agent: "worker", limit: "agent: 0.50 USD" }])
})

test("a subagent past its time limit is interrupted while its session goes on", async () => {
  const limits = { enabled: true, session: roomy, agent: { minutes: 0.02, dollars: 100 } }
  const { provider, tool, stops, work, session } = await start(limits)
  provider.script(
    family(
      [
        { tools: [{ name: "subagent", input: { agent: "general", description: "Look", prompt: "Look around" } }] },
        { text: "Started" },
      ],
      [{ text: "too late", delayMs: 600_000 }],
    ),
  )
  const id = await session("Hanging child")
  await tool.prompt(id, START)
  expect(await until(stops, (items) => items.length > 0)).toMatchObject([
    { parentId: id, agent: "general", limit: "agent: 0.02 minutes" },
  ])
  const before = work().length
  await tool.prompt(id, "go on")
  expect(work().length).toBeGreaterThan(before)
  expect(work().filter(isParent).map(sent).join()).not.toContain(REACHED)
})

test("a session at its time limit is asked for its report after the step that was running", async () => {
  const limits = { enabled: true, session: { minutes: 0.1, dollars: 100 }, agent: roomy }
  const { provider, tool, stops, work, session } = await start(limits)
  provider.script([{ tools: [read], delayMs: 7000 }, { text: "Report" }, { text: "one too many" }])
  await tool.prompt(await session("Time"), "go")
  expect(work()).toHaveLength(2)
  expect(sent(work()[1])).toContain(`${REACHED}: session time, limit 0.1 minutes`)
  expect(await until(stops, (items) => items.length > 0)).toMatchObject([
    { reason: "limit", limit: "session: 0.1 minutes", used: expect.stringMatching(/^0\.\d+ minutes$/) },
  ])
})

test("a step that hangs past the time limit is interrupted", async () => {
  const limits = { enabled: true, session: { minutes: 0.02, dollars: 100 }, agent: roomy }
  const { provider, tool, stops, work, session } = await start(limits)
  // Far longer than the test may run: only the interrupt lets the prompt end.
  provider.script([{ text: "too late", delayMs: 600_000 }])
  const id = await session("Hang")
  await tool.prompt(id, "go")
  expect(work()).toHaveLength(1)
  expect(await until(stops, (items) => items.length > 0)).toMatchObject([
    { session: id, limit: "session: 0.02 minutes" },
  ])
})

test("the time spent waiting for an approval does not count", async () => {
  const limits = { enabled: true, session: { minutes: 0.1, dollars: 100 }, agent: roomy }
  const { provider, tool, stops, work, session } = await start(limits)
  provider.script([{ tools: [write] }, { text: "done" }])
  const id = await session("Approval")
  await tool.api("PATCH", `/api/session/${id}`, {
    permissions: [{ action: "edit", resource: "*", effect: "ask" }],
  })
  await tool.api("POST", `/api/session/${id}/prompt`, { text: "go" })
  const asked = await until(
    async () => (await tool.api("GET", `/api/session/${id}/permission`)).data,
    (items: any[]) => items.length > 0,
  )
  // Longer than the whole limit of 6 seconds.
  await Bun.sleep(7000)
  await tool.api("POST", `/api/session/${id}/permission/${asked[0].id}/reply`, { decision: "once" })
  await tool.api("POST", `/api/experimental/session/${id}/wait`)
  expect(work()).toHaveLength(2)
  expect(sent(work()[1])).not.toContain(REACHED)
  expect(await stops()).toEqual([])
})

test("a subagent that waits for an approval does not hold up the limit of its session", async () => {
  const limits = { enabled: true, session: { minutes: 0.05, dollars: 100 }, agent: roomy }
  const { provider, tool, stops, work, session } = await start(limits)
  provider.script(
    family(
      [
        { tools: [{ name: "subagent", input: { agent: "general", description: "Look", prompt: "Look around" } }] },
        // Far longer than the test may run: only the interrupt lets the prompt end.
        { text: "too late", delayMs: 600_000 },
      ],
      [{ tools: [write] }],
    ),
  )
  const id = await session("Waiting child")
  await tool.api("PATCH", `/api/session/${id}`, {
    permissions: [{ action: "edit", resource: "*", effect: "ask" }],
  })
  await tool.prompt(id, START)
  const lines = await until(stops, (items) => items.some((line) => line.session === id))
  expect(lines).toMatchObject([{ session: id, limit: "session: 0.05 minutes" }])
  // The subagent did ask, so its question was open while the session ran out of time.
  expect(work().filter((request) => !isParent(request))).toHaveLength(1)
  expect(existsSync(path.join(tool.project, "after.txt"))).toBe(false)
})

/** The notes a person sees in the session. */
const shown = async (tool: TestTool.Tool, id: string) =>
  ((await tool.api("GET", `/api/session/${id}/message?limit=100`)).data as any[]).flatMap((message) =>
    message.type === "synthetic" && message.description ? [message.description] : [],
  )

test("a model without a price is named once per session, and the work goes on", async () => {
  const limits = { enabled: true, session: { minutes: 60, dollars: 1 }, agent: roomy }
  const { provider, tool, stops, notes, work, session } = await start(limits, {}, {}, { priced: false })
  provider.script([{ tools: [read], ...spend(2) }, { text: "done" }, { text: "done again" }])
  const id = await session("No price")
  const note = "The money limit cannot be checked: test/test-model has no known price"
  await tool.prompt(id, "go")
  expect(await shown(tool, id)).toEqual([note])
  await tool.prompt(id, "go on")
  expect(work()).toHaveLength(3)
  expect(await shown(tool, id)).toEqual([note])
  expect(await notes()).toEqual([note])
  expect(await stops()).toEqual([])
  const other = await session("Another")
  await tool.prompt(other, "go")
  expect(await shown(tool, other)).toEqual([note])
})

test("a model with a price gets no note", async () => {
  const limits = { enabled: true, session: roomy, agent: roomy }
  const { provider, tool, notes, session } = await start(limits)
  provider.script([{ text: "done" }])
  const id = await session("Price")
  await tool.prompt(id, "go")
  expect(await shown(tool, id)).toEqual([])
  expect(await notes()).toEqual([])
})

test("a subscription does not use up the money limit", async () => {
  const limits = { enabled: true, session: { minutes: 60, dollars: 1 }, agent: roomy }
  const env = { LEAN_TEST_SUBSCRIPTION: GO }
  const { provider, tool, rpc, stops, work, session } = await start(limits, { env }, {}, { id: GO })
  provider.script([{ tools: [read], ...spend(2) }, { text: "done", ...spend(2) }, { text: "done again" }])
  const id = await session("Subscription")
  await tool.prompt(id, "go")
  await tool.prompt(id, "go on")
  expect(work()).toHaveLength(3)
  expect(work().map(sent).join()).not.toContain(REACHED)
  expect(await stops()).toEqual([])
  // The engine itself counts the normal price.
  expect((await tool.api("GET", `/api/session/${id}`)).data.cost).toBeGreaterThanOrEqual(4)
  expect((await rpc("status", { sessionID: id })).spentUsd).toBeLessThan(1)
})

test("the same model with a key is stopped at the money limit", async () => {
  const limits = { enabled: true, session: { minutes: 60, dollars: 1 }, agent: roomy }
  const { provider, tool, rpc, stops, work, session } = await start(limits, {}, {}, { id: GO })
  provider.script([{ tools: [read], ...spend(2) }, { text: "Report" }])
  const id = await session("Key")
  await tool.prompt(id, "go")
  expect(sent(work()[1])).toContain(`${REACHED}: session money`)
  expect(await until(stops, (items) => items.length > 0)).toMatchObject([{ session: id, limit: "session: 1.00 USD" }])
  expect((await rpc("status", { sessionID: id })).spentUsd).toBeGreaterThanOrEqual(2)
})

test("what a subagent does on a subscription does not count for its session", async () => {
  const limits = { enabled: true, session: { minutes: 60, dollars: 1 }, agent: { minutes: 60, dollars: 1 } }
  const env = { LEAN_TEST_SUBSCRIPTION: GO }
  const { provider, tool, stops, work, session } = await start(limits, { env }, {}, { id: GO })
  provider.script(delegate("general", 2))
  await tool.prompt(await session("Subscribed child"), START)
  await both(work)
  expect(work().map(sent).join()).not.toContain(REACHED)
  expect(await stops()).toEqual([])
})

test("a call after the end of a subscription counts, those before it do not", async () => {
  const limits = { enabled: true, session: { minutes: 60, dollars: 1 }, agent: roomy }
  const env = { LEAN_TEST_SUBSCRIPTION: GO, LEAN_TEST_SUBSCRIPTION_END: "ended.txt" }
  const { provider, tool, rpc, work, session } = await start(limits, { env }, {}, { id: GO })
  provider.script([{ text: "done", ...spend(5) }, { tools: [read], ...spend(2) }, { text: "Report" }])
  const id = await session("Ended")
  await tool.prompt(id, "go")
  // The answer counts the first call, so that the subscription cannot end before that.
  expect((await rpc("status", { sessionID: id })).spentUsd).toBeLessThan(1)
  await writeFile(path.join(tool.project, "ended.txt"), "")
  await tool.prompt(id, "go on")
  expect(work()).toHaveLength(3)
  expect(sent(work()[2])).toMatch(/Limit reached: session money, limit 1\.00 USD, used 2\.0\d USD/)
})

test("a fork of a session on a subscription does not hide what the fork spends with a key", async () => {
  const limits = { enabled: true, session: { minutes: 60, dollars: 1 }, agent: roomy }
  const { provider, tool, work, session } = await start(limits, { env: { LEAN_TEST_SUBSCRIPTION: GO } })
  provider.script([{ text: "done", ...spend(5) }, { tools: [read], ...spend(2) }, { text: "Report" }])
  const id = await session("Original")
  await tool.api("POST", `/api/session/${id}/model`, { model: { providerID: GO, id: "test-model" } })
  await tool.prompt(id, "go")
  const fork = (await tool.api("POST", `/api/session/${id}/fork`, {})).data.id
  await tool.api("POST", `/api/session/${fork}/model`, { model: { providerID: "test", id: "test-model" } })
  await tool.prompt(fork, "go on")
  expect(work()).toHaveLength(3)
  expect(sent(work()[2])).toContain(`${REACHED}: session money`)
})

/** A session of the memory agent, made the way the agent makes it: without a parent, and naming the session it reads. */
const memorySession = (tool: TestTool.Tool, session: string) =>
  tool.createSession({ title: "Memory", metadata: { source: "memory", session } })

test("a memory session spends the money of the session it reads, and stops at the limit without a report", async () => {
  const limits = { enabled: true, session: { minutes: 60, dollars: 1 }, agent: roomy }
  const { provider, tool, stops, work, session } = await start(limits)
  provider.script([
    { text: "done", ...spend(0.25) },
    { tools: [read], ...spend(2) },
    { text: "Report", ...spend(0) },
  ])
  const id = await session("Read by the memory")
  await tool.prompt(id, "go")
  const memory = await memorySession(tool, id)
  await tool.prompt(memory, "read the log")
  // The first request of the memory session is its last: nobody asks it for a report.
  expect(work()).toHaveLength(2)
  const lines = await until(stops, (items) => items.length > 0)
  expect(lines).toMatchObject([{ session: memory, reason: "limit", limit: "session: 1.00 USD", used: "2.25 USD" }])
  expect(lines[0]).not.toHaveProperty("parentId")
  expect(await shown(tool, id)).toEqual([])
  // Another one, of a session at its limit, makes no request at all.
  await tool.prompt(await memorySession(tool, id), "read the log")
  expect(work()).toHaveLength(2)
  await tool.prompt(id, "go on")
  expect(work()).toHaveLength(3)
  expect(sent(work()[2])).toContain(`${REACHED}: session money, limit 1.00 USD, used 2.25 USD`)
})

test("a memory session that only names itself or a session that is gone counts for itself", async () => {
  const limits = { enabled: true, session: { minutes: 60, dollars: 1 }, agent: roomy }
  const { provider, tool, stops, work, session } = await start(limits)
  provider.script([{ tools: [read], ...spend(2) }, { text: "one too many" }, { text: "done" }])
  const first = await session("First")
  const second = await memorySession(tool, first)
  await tool.api("PATCH", `/api/session/${first}`, { metadata: { source: "memory", session: second } })
  await tool.prompt(second, "go")
  expect(work()).toHaveLength(1)
  expect(await until(stops, (items) => items.length > 0)).toMatchObject([{ session: second, used: "2.00 USD" }])
  await tool.prompt(await memorySession(tool, "ses_gone"), "go")
  expect(work()).toHaveLength(2)
})

test("a memory session past the time limit of the session it reads is interrupted at once", async () => {
  const limits = { enabled: true, session: { minutes: 0.05, dollars: 100 }, agent: roomy }
  const { provider, tool, stops, work, session } = await start(limits)
  // Far longer than the test may run: only the interrupt lets the prompt end.
  provider.script([{ text: "too late", delayMs: 600_000 }, { text: "Report" }])
  const id = await session("Slow memory")
  const memory = await memorySession(tool, id)
  await tool.prompt(memory, "read the log")
  const lines = await until(stops, (items) => items.length > 0)
  expect(lines).toMatchObject([{ session: memory, limit: "session: 0.05 minutes" }])
  // The time for a report would double it.
  expect(parseFloat(lines[0].used)).toBeLessThan(0.09)
  await tool.prompt(id, "go")
  expect(sent(work()[1])).toContain(`${REACHED}: session time, limit 0.05 minutes`)
})

test("after a restart what a memory session used still counts for the session it read", async () => {
  const limits = { enabled: true, session: { minutes: 60, dollars: 1 }, agent: roomy }
  const first = await start(limits)
  first.provider.script([{ text: "done", ...spend(2) }])
  const id = await first.session("Before the restart")
  await first.tool.prompt(await memorySession(first.tool, id), "read the log")
  await first.tool.end()
  const again = await start(limits, { home: first.tool.home })
  again.provider.script([{ text: "Report" }])
  await again.tool.prompt(id, "go on")
  expect(sent(again.work()[0])).toContain(`${REACHED}: session money, limit 1.00 USD, used 2.00 USD`)
})

for (const kind of ["subagent", "memory session"])
  test(`after a restart the minutes of a lone ${kind} count for the session above it as before`, async () => {
    const limits = { enabled: true, session: { minutes: 0.1, dollars: 100 }, agent: roomy }
    const first = await start(limits)
    first.provider.script([
      { tools: [read], delayMs: 4000 },
      { text: "too late", delayMs: 600_000 },
    ])
    const id = await first.session("Before the restart")
    const lone =
      kind === "subagent" ? await first.tool.createSession({ parentID: id }) : await memorySession(first.tool, id)
    await first.tool.api("POST", `/api/session/${lone}/prompt`, { text: "go" })
    // The session above it never worked, so only the time of the other one can count.
    const before = await until(
      async () => first.work(),
      (items) => items.length > 1,
    )
    expect(before).toHaveLength(2)
    await first.tool.end()
    const again = await start(limits, { home: first.tool.home })
    const mine = (request: FakeProvider.Request) => sent(request).includes("after the restart")
    again.provider.script((request) => (mine(request) ? { tools: [read], delayMs: 3000 } : { text: "done" }))
    await again.tool.prompt(id, "after the restart")
    expect(sent(again.work().filter(mine)[1])).toContain(`${REACHED}: session time`)
  })

const code = (body: string) => ({ name: "execute", input: { code: body } })

for (const directory of [".", "other"])
  test(`sessions that start each other share one money limit, also in the folder "${directory}"`, async () => {
    const limits = { enabled: true, session: { minutes: 60, dollars: 2 }, agent: roomy }
    const { provider, tool, stops, work, session } = await start(limits, { files: { "other/a.txt": "a" } })
    const next = code(
      `return await tools.vaxon.session.create({ title: "Next", directory: ${JSON.stringify(path.join(tool.project, directory))}, prompt: "start the next one" })`,
    )
    const isFirst = (request: FakeProvider.Request) =>
      !(request.body.messages ?? []).some((item) => item.role === "tool")
    const paid = () => work().filter(isFirst)
    // Every session starts the next one in its first step; without a limit the chain goes on to the end of the script.
    provider.script((request) => {
      if (request.kind !== "work") return { text: "Test title" }
      return isFirst(request) && paid().length <= 8 ? { tools: [next], ...spend(1.02) } : { text: "done" }
    })
    const id = await session("First")
    await tool.prompt(id, "start the next one")
    const lines = await until(stops, (items) => items.some((line) => line.session !== id))
    await Bun.sleep(1500)
    // Two sessions reach the limit and the next one reports; one more may start before their cost is known.
    expect(paid().length).toBeLessThan(5)
    expect(sent(paid().at(-1))).toContain(`${REACHED}: session money, limit 2.00 USD`)
    expect(lines.map((line) => line.limit)).toContain("session: 2.00 USD")
  })

test("a session that another one created counts for it after a restart, one that was only written to does not", async () => {
  const limits = { enabled: true, session: { minutes: 60, dollars: 1 }, agent: roomy }
  const first = await start(limits)
  const own = await first.session("Opened by the user")
  first.provider.script([
    {
      tools: [
        code(
          `return await Promise.all([
             tools.vaxon.session.create({ title: "Created" }),
             tools.vaxon.session.prompt({ sessionID: "${own}", text: "look" }),
           ])`,
        ),
      ],
    },
  ])
  const id = await first.session("Creator")
  await first.tool.prompt(id, "go")
  await first.tool.api("POST", `/api/experimental/session/${own}/wait`)
  const all = (await first.tool.api("GET", "/api/session")).data as { id: string; title: string }[]
  const created = all.find((item) => item.title === "Created")!.id
  first.provider.script([{ text: "done", ...spend(0.25) }])
  await first.tool.prompt(own, "go")
  first.provider.script([{ text: "done", ...spend(0.75) }])
  await first.tool.prompt(created, "go")
  await first.tool.end()
  // The creator's own requests cost a few cents; the session of the user would add 25.
  const USED = /Limit reached: session money, limit 1\.00 USD, used 1\.(2[5-9]|3\d) USD/
  const again = await start(limits, { home: first.tool.home })
  again.provider.script([{ tools: [read], ...spend(0.5) }, { text: "Report" }])
  await again.tool.prompt(created, "go on")
  expect(sent(again.work()[1])).toMatch(USED)
  again.provider.script([{ text: "Report" }])
  await again.tool.prompt(id, "go on")
  expect(sent(again.work().at(-1))).toMatch(USED)
})

test("model calls of one running script are stopped at the money limit", async () => {
  // The time for a report is as long as the time limit, so without a look at the money the script runs twice 9 seconds.
  const limits = { enabled: true, session: { minutes: 0.15, dollars: 1 }, agent: roomy }
  const env = { VAXON_FLAGS: "-full_codemode,codemode_agents" }
  const { provider, tool, stops, session } = await start(limits, { env })
  const isCall = (request: FakeProvider.Request) =>
    (request.body.messages ?? []).some((item) => item.content === "again")
  provider.script((request) => {
    if (isCall(request)) return { text: "ok", ...spend(0.5), delayMs: 200 }
    if (request.kind !== "work") return { text: "Test title" }
    return { tools: [code('while (true) await llm("again")')] }
  })
  const id = await session("Script")
  const begun = Date.now()
  await tool.prompt(id, "go")
  const took = Date.now() - begun
  expect(provider.requests.filter(isCall).length).toBeGreaterThan(2)
  expect(await until(stops, (items) => items.length > 0)).toMatchObject([{ session: id, limit: "session: 1.00 USD" }])
  expect(took).toBeLessThan(15_000)
})

const jump = (tool: TestTool.Tool, minutes: number) =>
  writeFile(path.join(tool.project, "clock.txt"), String(minutes * 60_000))

test("the time the PC slept does not count", async () => {
  const limits = { enabled: true, session: { minutes: 0.15, dollars: 100 }, agent: roomy }
  const { provider, tool, stops, work, session } = await start(limits)
  provider.script([{ tools: [read], delayMs: 3000 }, { text: "done" }])
  const turn = tool.prompt(await session("Sleep"), "go")
  await until(
    async () => work(),
    (items) => items.length > 0,
  )
  await jump(tool, 30)
  await turn
  expect(work()).toHaveLength(2)
  expect(sent(work()[1])).not.toContain(REACHED)
  expect(await stops()).toEqual([])
})

test("a clock that is set back takes no time off", async () => {
  const limits = { enabled: true, session: { minutes: 0.05, dollars: 100 }, agent: roomy }
  const { provider, tool, stops, work, session } = await start(limits)
  // Far longer than the test may run: only the interrupt lets the prompt end.
  provider.script([{ text: "too late", delayMs: 600_000 }])
  const id = await session("Set back")
  await tool.api("POST", `/api/session/${id}/prompt`, { text: "go" })
  await until(
    async () => work(),
    (items) => items.length > 0,
  )
  await jump(tool, -30)
  expect(await until(stops, (items) => items.length > 0)).toMatchObject([
    { session: id, limit: "session: 0.05 minutes" },
  ])
})

/**
 * Also keeps a line for each time the limits read the calls of a session or ask for the allowances. It is written where
 * the test runs, and wraps the limits before the usual stand-ins do, so that it sees the allowances of those.
 */
async function counting() {
  const folder = await mkdtemp(path.join(os.tmpdir(), "vaxon-limits-count-"))
  open.push(() => rm(folder, { recursive: true, force: true }))
  const file = path.join(folder, "count.ts")
  const module = (name: string) => JSON.stringify(path.join(import.meta.dir, name).replaceAll("\\", "/"))
  await writeFile(
    file,
    `import { appendFileSync } from "node:fs"
import { LeanFeatures } from ${module("../src/features")}
const keep = (value) => appendFileSync(process.env.LEAN_TEST_LINES, JSON.stringify(value) + "\\n")
const feature = LeanFeatures.ALL.find((item) => item.folder === "limits")
const real = feature.register
feature.register = (lean) => {
  const context = (input) => (keep({ kind: "read", session: input.sessionID }), lean.ctx.session.context(input))
  const allowances = () => (keep({ kind: "asked" }), lean.host.allowances())
  return real({
    ...lean,
    ctx: { ...lean.ctx, session: { ...lean.ctx.session, context } },
    host: { ...lean.host, allowances },
  })
}
await import(${module("fixture/limits/log.ts")})
`,
  )
  return file
}

const off = { enabled: false, session: roomy, agent: roomy }
const on = { enabled: true, session: roomy, agent: roomy }
const subscribed = { env: { LEAN_TEST_SUBSCRIPTION: GO } }
const small = { budget: { per_task: 100, per_project: 1 } }

/** Two sessions that worked while the limits were off, then the same tool with the limits on. */
async function earlier(options: TestTool.Options, limits: unknown = on, more: Record<string, unknown> = small) {
  const first = await start(off, options, {}, { id: GO })
  first.provider.script([
    { text: "done", ...spend(2) },
    { text: "done", ...spend(2) },
  ])
  const ids = [await first.session("One"), await first.session("Two")]
  for (const id of ids) await first.tool.prompt(id, "go")
  await first.tool.end()
  const again = await start(limits, { ...options, home: first.tool.home }, more, { id: GO })
  return { ...again, ids }
}

/** Sends a message and waits until it either reaches the model or needs the user's word. */
async function send({ tool, work }: Awaited<ReturnType<typeof start>>, id: string) {
  const before = work().length
  // Not awaited: it is not answered while the user's word is missing.
  void tool.api("POST", `/api/session/${id}/prompt`, { text: "go on" }).catch(() => {})
  const forms = async () => (await tool.api("GET", `/api/session/${id}/form`)).data as any[]
  const [asked] = await until(
    async () => [(await forms()).length, work().length - before],
    (counts) => counts[0]! + counts[1]! > 0,
  )
  return asked ? "stopped" : "sent"
}

test("work on a subscription made with the limits off does not use up the budget of the project", async () => {
  const again = await earlier(subscribed)
  again.provider.script([{ text: "done" }])
  expect(await send(again, await again.session("New"))).toBe("sent")
  await again.tool.api("POST", `/api/experimental/session/${again.ids[0]}/wait`)
  expect((await again.rpc("status", {})).spentUsd).toBeLessThan(0.5)
})

test("work with a key made with the limits off uses up the budget of the project", async () => {
  const again = await earlier({})
  expect(await send(again, await again.session("New"))).toBe("stopped")
  expect((await again.rpc("status", {})).spentUsd).toBeGreaterThanOrEqual(4)
})

test("of a session that went on while the limits were off only the part paid with a key counts", async () => {
  const first = await start(on, subscribed)
  first.provider.script([{ text: "done", ...spend(2) }])
  const id = await first.session("Followed")
  const model = (tool: TestTool.Tool, providerID: string) =>
    tool.api("POST", `/api/session/${id}/model`, { model: { providerID, id: "test-model" } })
  await model(first.tool, GO)
  await first.tool.prompt(id, "go")
  await first.tool.end()
  const between = await start(off, { ...subscribed, home: first.tool.home })
  between.provider.script([
    { text: "done", ...spend(2) },
    { text: "done", ...spend(3) },
  ])
  await between.tool.prompt(id, "on the subscription")
  await model(between.tool, "test")
  await between.tool.prompt(id, "with the key")
  await between.tool.end()
  const again = await start(on, { ...subscribed, home: first.tool.home })
  const spent = (await again.rpc("status", {})).spentUsd
  expect(spent).toBeGreaterThanOrEqual(3)
  expect(spent).toBeLessThan(3.5)
})

test("an old session that did not change is read once, also over a restart", async () => {
  const preload = await counting()
  const options = { ...subscribed, preload }
  const again = await earlier(options)
  const count = async (tool: Pick<typeof again, "kept">, kind: string) =>
    (await tool.kept()).filter((line) => line.kind === kind).length
  expect((await again.rpc("status", {})).spentUsd).toBeLessThan(0.5)
  expect(await count(again, "read")).toBe(2)
  // One question for the whole look, not one for each session.
  expect(await count(again, "asked")).toBe(1)
  await again.rpc("status", {})
  expect(await count(again, "read")).toBe(2)
  await again.tool.end()
  const later = await start(on, { ...options, home: again.tool.home }, small, { id: GO })
  expect((await later.rpc("status", {})).spentUsd).toBeLessThan(0.5)
  expect(await count(later, "read")).toBe(0)
  expect(await count(later, "asked")).toBe(0)
})

test("looking at an old session gives it no time and no note", async () => {
  // 1.2 seconds, which a session that counts as working is soon past.
  const limits = { enabled: true, session: { minutes: 0.02, dollars: 100 }, agent: roomy }
  const again = await earlier(subscribed, limits)
  await again.rpc("status", {})
  await Bun.sleep(3000)
  await again.rpc("status", {})
  expect(await again.stops()).toEqual([])
  expect(await again.notes()).toEqual([])
})

test("cost that no call explains any more is covered when every known call is", async () => {
  const first = await start(off, subscribed, {}, { id: GO })
  first.provider.script([
    { text: "done", ...spend(2) },
    { text: "done", ...spend(2) },
  ])
  const id = await first.session("Compacted")
  await first.tool.prompt(id, "go")
  await first.tool.api("POST", `/api/session/${id}/compact`, {})
  await first.tool.api("POST", `/api/experimental/session/${id}/wait`)
  await first.tool.prompt(id, "go on")
  const left = (await first.tool.api("GET", `/api/session/${id}/context`)).data as any[]
  // The first answer is out of reach now, while the engine still counts it.
  expect(left.filter((message) => message.type === "assistant")).toHaveLength(1)
  expect((await first.tool.api("GET", `/api/session/${id}`)).data.cost).toBeGreaterThanOrEqual(4)
  await first.tool.end()
  const again = await start(on, { ...subscribed, home: first.tool.home }, small, { id: GO })
  expect((await again.rpc("status", {})).spentUsd).toBeLessThan(0.5)
})

/** A call as the stand-in session lists it; a summary is the message of a compaction. */
const call = (providerID: string, cost: number, type = "assistant") => ({ type, providerID, cost, at: Date.now() })

/**
 * Stands in for what the engine says about one session, its cost and its calls, so that a test can bill a summary before
 * its message is there. Only the limits see it; it is read from the file stand.json of the project.
 */
async function standing() {
  const folder = await mkdtemp(path.join(os.tmpdir(), "vaxon-limits-stand-"))
  open.push(() => rm(folder, { recursive: true, force: true }))
  const file = path.join(folder, "stand.ts")
  const module = (name: string) => JSON.stringify(path.join(import.meta.dir, name).replaceAll("\\", "/"))
  const effect = JSON.stringify(Bun.resolveSync("effect", import.meta.dir).replaceAll("\\", "/"))
  await writeFile(
    file,
    `import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { DateTime, Effect } from ${effect}
import { LeanFeatures } from ${module("../src/features")}
const feature = LeanFeatures.ALL.find((item) => item.folder === "limits")
const real = feature.register
feature.register = (lean) => {
  const file = path.join(lean.folders.project, "stand.json")
  const stand = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {})
  const priced = (session) => (session.id === stand().id ? { ...session, cost: stand().cost } : session)
  const get = (input) => Effect.map(lean.ctx.session.get(input), priced)
  const list = (input) => Effect.map(lean.ctx.session.list(input), (page) => ({ ...page, data: page.data.map(priced) }))
  const message = ({ type, providerID, cost, at }) =>
    ({ type, status: "completed", cost, model: { providerID }, time: { created: DateTime.makeUnsafe(at) } })
  const context = (input) =>
    input.sessionID === stand().id ? Effect.sync(() => stand().calls.map(message)) : lean.ctx.session.context(input)
  return real({ ...lean, ctx: { ...lean.ctx, session: { ...lean.ctx.session, get, list, context } } })
}
await import(${module("fixture/limits/log.ts")})
`,
  )
  return file
}

/** A session on a subscription with the limits on, what the engine says about it, and what the limits make of it. */
async function standIn() {
  const tool = await start(on, { ...subscribed, preload: await standing() }, {}, { id: GO })
  const id = await tool.session("Stand-in")
  const stand = (cost: number, ...calls: ReturnType<typeof call>[]) =>
    writeFile(path.join(tool.tool.project, "stand.json"), JSON.stringify({ id, cost, calls }))
  // The log is a stand-in, so the status shows the number of the limits themselves.
  const money = async () => (await tool.rpc("status", {})).spentUsd as number
  /** A first message, from which on the limits follow the session. */
  const follow = () => {
    tool.provider.script([{ text: "done" }])
    return tool.tool.prompt(id, "go")
  }
  return { stand, money, follow }
}

test("a summary that is billed before its message does not hide a later call with a key", async () => {
  const { stand, money, follow } = await standIn()
  const first = call(GO, 2)
  await stand(2, first)
  await follow()
  expect(await money()).toBe(0)
  await stand(2.5, first)
  expect(await money()).toBe(0.5)
  const key = call("test", 1)
  await stand(3.5, first, key)
  expect(await money()).toBe(1.5)
  await stand(3.75, call(GO, 0.5, "compaction"), call(GO, 0.25))
  expect(await money()).toBe(1)
})

test("of a followed session cost without a call counts, what was there before the limits looked does not", async () => {
  const { stand, money, follow } = await standIn()
  const first = call(GO, 2)
  await stand(3, first)
  await follow()
  expect(await money()).toBe(0)
  await stand(3.5, first)
  expect(await money()).toBe(0.5)
})

test("of an old session with calls on a subscription and with a key the cost without a call counts", async () => {
  const { stand, money } = await standIn()
  await stand(10, call(GO, 2), call("test", 3))
  expect(await money()).toBe(8)
})
