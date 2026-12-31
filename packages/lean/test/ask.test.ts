import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { symlink } from "node:fs/promises"
import path from "node:path"
import { LeanAskAnswer } from "../src/ask/answer"
import { LeanAskClean } from "../src/ask/clean"
import { LeanAskRoute } from "../src/ask/route"
import { LeanMemoryChain } from "../src/memory/store/chain"
import { LeanSqlite } from "../src/sqlite"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

/** One yes or no question of a decision request, with the text it is about when there is one. */
interface Asked {
  readonly statement: string
  readonly text: string
  readonly body: string
}
/** The weight of one question; `fail` lets the whole request fail. */
type Decide = (asked: Asked) => number | "fail"

interface Options {
  readonly lean?: Record<string, unknown>
  readonly files?: Record<string, string>
  readonly decide?: Decide
  readonly delayMs?: number
  readonly agents?: Record<string, unknown>
  readonly preload?: string
}

const CHAIN = { decision: { chain: ["test/test-decision"] } }
const ON = { ...CHAIN, ask: { enabled: true } }
/** The memory without its own agent at work, which would ask questions of its own. */
const QUIET = { enabled: true, triggers: { turn_end: false, every_minutes: 0, before_compaction: false } }
const REMEMBERS = { ...ON, log: { enabled: true }, memory: QUIET }

const strings = (value: unknown): readonly string[] =>
  typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : []

/** The input of a decision request, wherever the protocol puts it. */
function inputOf(body: FakeProvider.Body) {
  const { questions: _, ...rest } = body
  for (const text of strings(rest)) if (text.startsWith("{")) return JSON.parse(text)
  return rest
}

function decisionAnswer(request: FakeProvider.Request, decide: Decide): FakeProvider.Answer {
  const input = JSON.stringify(inputOf(request.body))
  const texts = findTexts(inputOf(request.body))
  const weights = Object.entries(request.body.questions ?? {}).map(([name, question]) => {
    const statement = strings(question).find((text) => /[ .]/.test(text)) ?? ""
    const number = Number(statement.match(/^Text (\d+) contains/)?.[1] ?? 0)
    return [name, decide({ statement, text: number ? texts[number - 1]! : "", body: input })] as const
  })
  if (weights.some(([, weight]) => weight === "fail")) return { status: 400, text: "not today" }
  return { chances: Object.fromEntries(weights) as Record<string, number> }
}

function findTexts(value: unknown): string[] {
  if (!value || typeof value !== "object") return []
  if ("texts" in value && Array.isArray(value.texts)) return value.texts.map((item: { text: string }) => item.text)
  return Object.values(value).flatMap(findTexts)
}

async function until<A>(read: () => Promise<A> | A, done: (value: A) => boolean) {
  const end = Date.now() + 15_000
  while (true) {
    const value = await read()
    if (done(value) || Date.now() > end) return value
    await Bun.sleep(50)
  }
}

function git(cwd: string, ...args: string[]) {
  const settings = ["user.name=test", "user.email=test@example.invalid", "commit.gpgsign=false", "core.autocrlf=false"]
  const ran = Bun.spawnSync(["git", ...settings.flatMap((item) => ["-c", item]), ...args], { cwd })
  if (ran.exitCode !== 0) throw new Error(ran.stderr.toString())
}

async function start(options: Options = {}) {
  const calls: { name: string; input: unknown }[] = []
  /** The time each decision took, so that a test can see which of them ran side by side. */
  const spans: { body: string; from: number; to: number }[] = []
  const provider = FakeProvider.start(async (request) => {
    if (request.kind === "decision") {
      const span = { body: JSON.stringify(request.body), from: Date.now(), to: Infinity }
      spans.push(span)
      if (options.delayMs) await Bun.sleep(options.delayMs)
      span.to = Date.now()
      return decisionAnswer(request, options.decide ?? (() => 0))
    }
    if (request.kind === "title") return { text: "Test title" }
    const call = calls.shift()
    if (!call) return { text: "done" }
    const code = `return await tools[${JSON.stringify(call.name)}](${JSON.stringify(call.input)})`
    // Reading and asking are offered directly, everything else through Code Mode.
    return { tools: [call.name === "read" || call.name === "ask" ? call : { name: "execute", input: { code } }] }
  })
  open.push(provider.stop)
  const lean = options.lean ?? ON
  const tool = await TestTool.start({
    files: options.files,
    preload: options.preload,
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      ...(options.agents ? { agents: options.agents } : {}),
      providers: { test: provider.settings(["test-model", "other"], ["test-decision"]) },
      lean,
    },
  })
  open.push(tool.stop)
  git(tool.project, "init", "-q")
  const work = () => provider.requests.filter((request) => request.kind === "work")
  const decisions = () => provider.requests.filter((request) => request.kind === "decision")
  /** Lets the model make one call and returns what it got back. */
  const call = async (name: string, input: unknown, agent = "build") => {
    calls.push({ name, input })
    const session = await tool.createSession({ title: "Ask", agent })
    await tool.prompt(session, "go")
    const answered = work()
      .at(-1)!
      .body.messages!.findLast((message) => message.role === "tool")
    return FakeProvider.textOf(answered?.content)
  }
  const ask = (input: Record<string, unknown>, agent?: string) => call("ask", input, agent)
  const lines = async (): Promise<any[]> => {
    const files = [...new Bun.Glob("sessions/*.jsonl").scanSync({ cwd: path.join(tool.project, ".lean") })]
    const texts = await Promise.all(files.map((file) => Bun.file(path.join(tool.project, ".lean", file)).text()))
    return texts
      .flatMap((text) => text.trim().split("\n"))
      .map((line) => JSON.parse(line))
      .sort((a, b) => a.at - b.at)
  }
  /** Puts facts into the memory of the project, each `use` unless it says otherwise. */
  const remember = async (facts: readonly { id: string; text: string; trust?: string }[]) => {
    const file = path.join(tool.project, ".lean", "memory.db")
    const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
    await until(async () => {
      await tool.api("POST", `/api/rpc/vaxon.lean/status?${at}`, { input: {} }).catch(() => undefined)
      return existsSync(file)
    }, Boolean)
    const db = LeanSqlite.open(file)
    let before = ""
    for (const { id, text, trust = "user" } of facts) {
      const row = {
        id,
        category: "decision",
        text,
        why: "",
        scope: "project",
        trust,
        session: "ses_1",
        events: '["e1"]',
        quote: text,
        files: "[]",
        tags: "[]",
        git_commit: null,
        valid_from: 1,
        replaces: null,
        decision_id: "d",
        created_at: 5,
      }
      const hash = LeanMemoryChain.hash(row, before)
      const values = { ...row, prev_hash: before, hash }
      db.run(
        `INSERT INTO facts (${Object.keys(values).join(", ")}) VALUES (${Object.keys(values)
          .map(() => "?")
          .join(", ")})`,
        ...Object.values(values),
      )
      before = hash
    }
    db.close()
  }
  return { provider, tool, work, decisions, spans, call, ask, lines, remember }
}

const filler = (count: number, special: Record<number, string> = {}) =>
  Array.from({ length: count }, (_, i) => `${special[i + 1] ?? `padding ${i + 1}`}\n`).join("")
const holding =
  (needle: string, weight = 0.93): Decide =>
  ({ text }) =>
    text.includes(needle) ? weight : 0.04

const NEEDLE = "The  pump\tstarts at 7 bar; never above."

test("an answer that stands once in 20,000 lines comes back byte for byte with its number, also across a cut", async () => {
  // Blocks start every 70 lines and are 80 long, so line 71 is where the second one starts.
  const { ask, decisions } = await start({
    files: { "a.log": filler(20_000, { 12_345: NEEDLE }), "b.log": filler(20_000, { 70: "It ends", 71: NEEDLE }) },
    decide: holding("7 bar"),
  })
  const first = await ask({ queries: ["at which pressure does it begin"], path: "a.log" })
  expect(first).toEndWith(`\n12345: ${NEEDLE}`)
  expect(first).toStartWith("sure, weight 0.93, source file\na.log:")
  expect(await ask({ queries: ["at which pressure does it begin"], path: "b.log" })).toContain(`71: ${NEEDLE}`)
  // The path says where to look, so nobody is asked about a source.
  expect(decisions().some((request) => JSON.stringify(request.body).includes("The answer to this is in"))).toBe(false)
})

test("an answer that is not there is not found, and one in a failed block is not searched", async () => {
  const text = filler(3_000, { 2_000: "BROKEN" })
  const { ask } = await start({
    files: { "a.log": text, "b.log": filler(300) },
    decide: ({ body }) => (body.includes("BROKEN") ? "fail" : 0.1),
  })
  const absent = await ask({ queries: ["which pressure"], path: "b.log" })
  expect(absent).toContain("not found in: file")
  expect(absent).toContain("searched:\n- b.log:1-80")
  expect(absent).not.toContain("not searched")
  const failed = await ask({ queries: ["which pressure"], path: "a.log" })
  expect(failed).toContain("not searched:\n- a.log:")
  expect(failed).not.toContain("not found")
})

test("a text beyond the most blocks of a question is not searched", async () => {
  const { ask, decisions } = await start({
    lean: { ...CHAIN, ask: { enabled: true, max_blocks: 5 } },
    files: { "a.log": filler(3_000) },
  })
  const answer = await ask({ queries: ["which pressure"], path: "a.log" })
  expect(answer).toContain("a part was not searched")
  expect(answer).not.toContain("not found")
  const blocks = decisions().map((request) => findTexts(inputOf(request.body)).length)
  expect(blocks[0]).toBe(5)
})

test("a decision is looked for in the memory, a failure in the log, and a new source is one line in the list", async () => {
  const decide: Decide = ({ statement, text }) => {
    if (statement.includes("is in what is remembered")) return routed === "memory" ? 0.9 : 0.1
    if (statement.includes("is in what happened")) return routed === "log" ? 0.9 : 0.1
    if (statement.includes("is in the recipes")) return routed === "recipes" ? 0.9 : 0.1
    if (statement.includes("is in")) return 0.2
    if (statement.startsWith("Fact")) return 0.9
    return /budget of the router|exploded|Boil/.test(text) ? 0.9 : 0.1
  }
  let routed = "memory"
  const { ask, call, remember, lines } = await start({
    lean: REMEMBERS,
    decide,
    preload: path.join(import.meta.dir, "fixture/ask/one-more.ts"),
  })
  await remember([{ id: "fact_budget", text: "The budget of the router is 50 cents" }])
  const decided = await ask({ queries: ["what did we decide about the router budget"] })
  expect(decided).toStartWith("sure, weight 0.90, source memory\nmemory:fact_budget:1")
  expect(decided).toContain("1: The budget of the router is 50 cents")
  expect(decided).toContain("mark: use")

  routed = "log"
  await call("shell", { command: "echo migration exploded; exit 3" })
  const failure = await ask({ queries: ["why did the migration fail"] })
  expect(failure).toStartWith("sure, weight 0.90, source log\nlog:ses_")
  expect(failure).toContain("exploded")

  routed = "recipes"
  expect(await ask({ queries: ["how long does it take to make soup"] })).toBe(
    "sure, weight 0.90, source recipes\nrecipes:soup:7\n7: Boil the soup for 40 minutes",
  )
  // Both points are in the log, with the weight and the limit it was held against.
  const points = (await lines()).filter((line) => line.kind === "decision")
  const last = (point: string) => points.findLast((line) => line.point === point)
  expect(last("ask_route")).toMatchObject({ chosen: "recipes", rule: "every source from 0.5, else the best two" })
  expect(last("ask_route").outcome).toEqual({ verdict: "open" })
  expect(last("ask_read")).toMatchObject({
    chosen: "recipes:soup:7 with 0.9",
    rule: "the best weight; sure from 0.8, unsure from 0.5",
    outcome: { verdict: "open" },
  })
  expect(last("ask_read").options).toEqual([{ value: "text1.wording1", weight: 0.9 }])
})

test("a script tells the source from a session, a quoted error, a path or a name, and a weak answer keeps the best two", () => {
  const sources = ["memory", "log", "docs", "code"].map((name) => ({
    name,
    holds: name,
    find: () => undefined as never,
  }))
  const told = (query: string, rest = {}) =>
    LeanAskRoute.byScript({ queries: [query], folder: false, sources, ...rest })
  expect(told("what happened in ses_0abcDEF?")).toEqual(["log"])
  expect(told('why did it say "connection refused by host"')).toEqual(["log"])
  expect(told("why did it say `Cannot find module x`")).toEqual(["log"])
  expect(told('where is the button "Save all"')).toBeUndefined()
  expect(told("why can't the user's page fail")).toBeUndefined()
  expect(told("x", { path: "a.log" })).toEqual(["file"])
  expect(told("x", { path: "src", folder: true })).toEqual(["docs", "code"])
  expect(told("x", { path: "a.log", source: "log" })).toEqual(["log"])
  const names = sources.map((source) => source.name)
  const choose = (weights: Record<string, number>) => LeanAskRoute.choose(names, new Map(Object.entries(weights)), 0.5)
  expect(choose({ memory: 0.5, log: 0.7, docs: 0.49, code: 0.9 })).toEqual(["code", "log", "memory"])
  expect(choose({ memory: 0.1, log: 0.2, docs: 0.4, code: 0.3 })).toEqual(["docs", "code"])
})

const KEY = `sk-${"a1".repeat(12)}`
const PRIVATE = [
  `${"-".repeat(5)}BEGIN RSA PRIVATE KEY${"-".repeat(5)}`,
  ...Array.from({ length: 40 }, () => "MIIEowIBAAKCAQEA"),
  "-----END RSA PRIVATE KEY-----",
]

test("a file the agent may not read is neither opened nor sent, and no key reaches the provider", async () => {
  const files = {
    "docs/pump.md": `The pump starts at 7 bar\nThe pump key is ${KEY} for now\n`,
    "docs/pem.md": `${PRIVATE.join("\n")}\nThe pump rests at 2 bar\n`,
    "hidden/pump.md": "The pump HIDDENWORD at 9 bar\n",
    ".env": "PUMP=ENVWORD\n",
  }
  const { ask, tool, provider } = await start({
    files,
    decide: holding("The pump key"),
    agents: { build: { permissions: [{ action: "read", resource: "hidden/*", effect: "deny" }] } },
  })
  await symlink("../hidden/pump.md", path.join(tool.project, "docs/link.md"))
  const answer = await ask({ queries: ["what is the key of the pump"], source: "docs" })
  expect(answer).toContain("2: The pump key is [removed] for now")
  expect(answer).toContain("([removed] stands for a secret taken out of line 2)")
  expect(answer).toContain("- hidden/pump.md: may not be read")
  expect(answer).toContain("- docs/link.md: may not be read")
  expect(await ask({ queries: ["what is the pump"], path: "hidden/pump.md" })).toBe(
    "No answer in what was searched, and a part was not searched.\n\nnot searched:\n- hidden/pump.md: may not be read",
  )
  for (const path of [".env", "docs/link.md"]) expect(await ask({ queries: ["pump"], path })).toContain("not searched:")
  // The lines after a removed key keep their numbers.
  expect(LeanAskClean.text(files["docs/pem.md"]).split("\n")[42]).toBe("The pump rests at 2 bar")
  const sent = JSON.stringify(provider.requests.map((request) => request.body))
  expect(sent).toContain("The pump rests at 2 bar")
  for (const secret of [KEY, "HIDDENWORD", "ENVWORD", "MIIEow"]) expect(sent).not.toContain(secret)
})

test("the log does not show another agent the output of a file that it may not read", async () => {
  const { ask, call, decisions, tool, provider } = await start({
    lean: { ...ON, log: { enabled: true } },
    files: { "hidden.md": "The pump HIDDENWORD at 9 bar\n" },
    decide: ({ text }) => (text ? 0.9 : 0.1),
    agents: {
      reader: { mode: "primary", permissions: [{ action: "read", resource: "hidden.md", effect: "deny" }] },
    },
  })
  expect(await call("read", { path: "hidden.md" })).toContain("HIDDENWORD")
  await call("write", { path: "copy.md", content: "HIDDENWORD again" })
  const from = provider.requests.length
  const answers = [
    await ask({ queries: ["what does hidden say about the pump"], source: "log" }, "reader"),
    await ask({ queries: ["HIDDENWORD"], source: "log" }, "reader"),
  ]
  expect(answers[0]).toContain("source log")
  expect(answers[0]).toContain("not shown, it may hold a file that this agent may not read")
  // The log itself is no way around it.
  const [name] = [...new Bun.Glob("sessions/*.jsonl").scanSync({ cwd: path.join(tool.project, ".lean") })]
  answers.push(await ask({ queries: ["pump"], path: `.lean/${name}` }, "reader"))
  expect(answers[2]).toContain('only the source "log" reads it')
  expect(answers.join("\n")).not.toContain("HIDDENWORD at")
  expect(decisions().length).toBeGreaterThan(0)
  const sent = JSON.stringify(provider.requests.slice(from).filter((request) => request.kind === "decision"))
  expect(sent).not.toContain("HIDDENWORD at")
})

test("without an answer of a decision model the matches of the script come back as not weighed", async () => {
  const { ask } = await start({
    files: { "docs/pump.md": "The pump starts at 7 bar\n" },
    decide: () => "fail",
  })
  const answer = await ask({ queries: ["when does the pump start"] })
  expect(answer).toStartWith("not weighed, source docs\ndocs/pump.md:1\n1: The pump starts at 7 bar")
  expect(answer).toContain("- docs: no decision model answered")
  expect(answer).not.toContain("not found")
})

test("a raised limit turns a sure answer into an unsure one, and the limit of a source wins", async () => {
  const files = { "docs/pump.md": "The pump starts at 7 bar\n" }
  const first = async (ask: Record<string, unknown>) => {
    const started = await start({
      lean: { ...CHAIN, ask: { enabled: true, ...ask } },
      files,
      decide: holding("7 bar", 0.9),
    })
    return (await started.ask({ queries: ["when does the pump start"], source: "docs" })).split("\n")[0]
  }
  expect(await first({ sure: 0.8 })).toBe("sure, weight 0.90, source docs")
  expect(await first({ sure: 0.95 })).toBe("unsure, weight 0.90, source docs")
  expect(await first({ sure: 0.95, per_source: { docs: { sure: 0.85 } } })).toBe("sure, weight 0.90, source docs")
})

test("three facts by id come in one call without a decision", async () => {
  const { ask, remember, decisions } = await start({ lean: REMEMBERS })
  await remember([1, 2, 3].map((id) => ({ id: `fact_${id}`, text: `Rule number ${id}` })))
  const answer = await ask({ refs: ["fact_3", "memory:fact_1", "fact_2", "fact_9"] })
  expect(answer.match(/\d: Rule number \d/g)).toEqual(["1: Rule number 3", "1: Rule number 1", "1: Rule number 2"])
  expect(answer.match(/mark: use/g)).toHaveLength(3)
  expect(answer).toContain("fact_9: no fact in force has this id")
  expect(decisions()).toEqual([])
})

/** What the model gets for one message: the instructions and the message itself. */
const seen = (request: FakeProvider.Request) => {
  const messages = request.body.messages!
  return {
    system: JSON.stringify(messages.filter((message) => message.role === "system")),
    user: FakeProvider.textOf(messages.findLast((message) => message.role === "user")?.content),
  }
}

test("a fact that fits is named in one line at the end of the message and never in the instructions", async () => {
  const { tool, work, remember, decisions } = await start({
    lean: REMEMBERS,
    decide: ({ statement }) => (/^Fact \d+ settles part of the task/.test(statement) ? 0.75 : 0),
  })
  await remember([
    { id: "fact_index", text: "The index is stored in one SQLite file" },
    { id: "fact_guess", text: "The index is rebuilt by the writer", trust: "writer" },
  ])
  const send = async (text: string) => {
    await tool.prompt(await tool.createSession({ title: "Hint" }), text)
    return seen(work().at(-1)!)
  }
  const plain = await send("hello there")
  expect(plain.user).toBe("hello there")
  // Nothing was found, so nobody was asked.
  expect(decisions()).toEqual([])
  const hinted = await send("change where the index lives")
  expect(decisions()).toHaveLength(1)
  expect(hinted.user).toBe(
    'change where the index lives\n\nMemory already holds: fact_index decision "The index is stored". Read with ask refs [fact_index].',
  )
  expect(hinted.system).toBe(plain.system)
})

test("the hint names at most five facts and only those from the limit on", async () => {
  let weak = 0
  const { tool, work, remember } = await start({
    lean: REMEMBERS,
    decide: ({ statement }) => (Number(statement.match(/^Fact (\d+)/)?.[1]) <= weak ? 0.69 : 0.7),
  })
  await remember(Array.from({ length: 8 }, (_, i) => ({ id: `fact_${i}`, text: `The index rule ${i} is here` })))
  const named = async () => {
    await tool.prompt(await tool.createSession({ title: "Hint" }), "change the index")
    return seen(work().at(-1)!)
      .user.match(/refs \[(.*)\]/)?.[1]
      ?.split(", ")
  }
  expect(await named()).toHaveLength(5)
  weak = 5
  expect(await named()).toHaveLength(3)
})

test("the hint is decided beside the router, so the message waits only once", async () => {
  const { tool, work, remember, spans } = await start({
    lean: {
      ...REMEMBERS,
      decision: { chain: ["test/test-decision"], timeout_seconds: 10 },
      router: { mode: "auto", strong: "test/test-model", allowed: ["test/test-model", "test/other"] },
    },
    preload: path.join(import.meta.dir, "fixture/ask/choice.ts"),
    delayMs: 1_500,
    decide: () => 0.9,
  })
  await remember([{ id: "fact_index", text: "The index is stored in one SQLite file" }])
  await tool.prompt(await tool.createSession({ title: "Hint" }), "change the index")
  expect(seen(work().at(-1)!).user).toContain("Read with ask refs [fact_index]")
  const hint = spans.filter((span) => span.body.includes("settles part of the task"))
  const router = spans.filter((span) => !span.body.includes("settles part of the task"))
  expect(hint).toHaveLength(1)
  expect(router.length).toBeGreaterThan(0)
  // Each began before the other had its answer.
  expect(router.some((span) => span.from < hint[0]!.to && hint[0]!.from < span.to)).toBe(true)
})

test("an answer that comes too late gives no hint and does not hold the message", async () => {
  const { tool, work, remember, decisions } = await start({
    lean: { ...REMEMBERS, decision: { chain: ["test/test-decision"], timeout_seconds: 1 } },
    delayMs: 4_000,
    decide: () => 0.9,
  })
  await remember([{ id: "fact_index", text: "The index is stored in one SQLite file" }])
  await tool.prompt(await tool.createSession({ title: "Hint" }), "change the index")
  expect(decisions().length).toBeGreaterThan(0)
  expect(seen(work().at(-1)!).user).toBe("change the index")
})

test("an answer that comes too late with the router off gives no hint and does not hold the message", async () => {
  const { tool, work, remember, decisions } = await start({
    lean: { ...REMEMBERS, decision: { chain: ["test/test-decision"], timeout_seconds: 10 } },
    delayMs: 6_000,
    decide: () => 0.9,
  })
  await remember([{ id: "fact_index", text: "The index is stored in one SQLite file" }])
  const session = await tool.createSession({ title: "Hint" })
  const sent = Date.now()
  const prompting = tool.prompt(session, "change the index")
  const first = await until(() => work()[0], Boolean)
  const took = Date.now() - sent
  await prompting
  expect(decisions().length).toBeGreaterThan(0)
  expect(seen(first!).user).toBe("change the index")
  expect(took).toBeLessThan(5_000)
})

test("an answer after 500 ms with the router off still gives the hint", async () => {
  const { tool, work, remember } = await start({
    lean: REMEMBERS,
    delayMs: 500,
    decide: () => 0.9,
  })
  await remember([{ id: "fact_index", text: "The index is stored in one SQLite file" }])
  await tool.prompt(await tool.createSession({ title: "Hint" }), "change the index")
  expect(seen(work().at(-1)!).user).toContain("Read with ask refs [fact_index]")
})

test("an answer after four seconds still gives the hint beside the router", async () => {
  const { tool, work, remember } = await start({
    lean: {
      ...REMEMBERS,
      decision: { chain: ["test/test-decision"], timeout_seconds: 10 },
      router: { mode: "auto", strong: "test/test-model", allowed: ["test/test-model", "test/other"] },
    },
    preload: path.join(import.meta.dir, "fixture/ask/choice.ts"),
    delayMs: 4_000,
    decide: () => 0.9,
  })
  await remember([{ id: "fact_index", text: "The index is stored in one SQLite file" }])
  await tool.prompt(await tool.createSession({ title: "Hint" }), "change the index")
  expect(seen(work().at(-1)!).user).toContain("Read with ask refs [fact_index]")
})

test("a line of more than 2,000 characters is cut around the hit, and refused files are summed up", () => {
  const long = `${"x".repeat(5_000)} the pump starts here ${"y".repeat(5_000)}`
  const shown = LeanAskAnswer.passage({ ref: "a.json", firstLine: 4, text: long }, ["pump", "starts"])
  expect(shown).toContain("the pump starts here")
  expect(shown).toMatch(/\[cut: characters \d+ to \d+ of 10022\]$/)
  expect(shown.length).toBeLessThan(2_100)
  const source = { name: "docs", holds: "", find: () => undefined as never }
  const refused = Array.from({ length: 14 }, (_, i) => `f${i}.md: ${i % 2 ? "binary" : "may not be read"}`)
  const result = {
    source,
    passages: [],
    unsure: 0.5,
    read: { kind: "not_found", searched: [], notSearched: [] } as const,
    notSearched: refused,
  }
  const text = LeanAskAnswer.render([result], ["pump"])
  expect(text).toStartWith("not found in: docs")
  expect(text.match(/^- f\d+\.md/gm)).toHaveLength(10)
  expect(text).toEndWith("- and 4 more")
  // A part that is missing is never "not found", and it is named before the refused ones.
  const missing = LeanAskAnswer.render([{ ...result, notSearched: [...refused, "big.md: over 5 MB"] }], ["pump"])
  expect(missing).toContain("not searched:\n- big.md: over 5 MB\n- f0.md")
  expect(missing).not.toContain("not found")
})

test("with the switch off there is no tool and each request is the same as without these settings", async () => {
  const first = async (lean: Record<string, unknown>) => {
    const { tool, work } = await start({ lean })
    await tool.prompt(await tool.createSession({ title: "Same" }), "hello")
    expect(work()).toHaveLength(1)
    return JSON.stringify(work()[0]!.body).replaceAll(JSON.stringify(tool.home).slice(1, -1), "<home>")
  }
  const off = await first({ ask: { enabled: false, memory_hint: true, sure: 0.9 } })
  expect(off).toBe(await first({}))
  expect(off).not.toContain("Finds the answer to a question")
  expect(await first(ON)).toContain("Finds the answer to a question")
})
