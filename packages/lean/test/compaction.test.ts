import { afterEach, expect, test } from "bun:test"
import path from "node:path"
import { Effect, Ref } from "effect"
import { LeanFeatures } from "../src/features"
import type { Lean } from "../src/lean"
import type { LeanLines } from "../src/lines"
import { LeanRuntime } from "../src/runtime"
import { INERT, type Services } from "../src/services"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

const line = (fields: Record<string, unknown>) => ({ status: "ok", name: "x", at: 1, ...fields })
const records = (file: string) => ({
  lines: [
    line({ kind: "user", text: "USER-WORDS keep the old API" }),
    line({ kind: "system", event: "files_changed", files: [file] }),
    line({
      kind: "tool",
      name: "todowrite",
      input: JSON.stringify({ todos: [{ content: "OPEN-TASK write the docs", status: "pending" }] }),
    }),
    line({ kind: "check", command: "CHECK-COMMAND", level: "quick", exit: 2, status: "failed" }),
  ],
})

const SUMMARY = "## Objective\n- Test summary\n\n## Next Move\n1. (none)"
/** What makes a folder a git project; only there the engine knows which files a step changed. */
const GIT = { ".git/HEAD": "ref: refs/heads/main\n", ".git/objects/.keep": "", ".git/refs/.keep": "" }

/** With `known` as "real" the log and the checks are the real ones, in a git project. */
async function start(lean: Record<string, unknown> | undefined, known: "real" | object = records("src/CHANGED.ts")) {
  const provider = FakeProvider.start((request) => {
    if (request.kind === "summary") return { text: SUMMARY }
    return { text: request.kind === "title" ? "Test title" : "done" }
  })
  open.push(provider.stop)
  const tool = await TestTool.start({
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: provider.settings(["test-model"], ["test-decision"]) },
      ...(lean === undefined ? {} : { lean }),
    },
    ...(known === "real"
      ? { files: GIT }
      : {
          files: { "records.json": JSON.stringify(known), "note.txt": "a note" },
          preload: path.join(import.meta.dir, "fixture/compaction/stand-in.ts"),
        }),
  })
  open.push(tool.stop)
  const work = () => provider.requests.filter((request) => request.kind === "work")
  const summaries = () => provider.requests.filter((request) => request.kind === "summary")
  const compact = async (session: string) => {
    await tool.api("POST", `/api/session/${session}/compact`, {})
    await tool.api("POST", `/api/experimental/session/${session}/wait`)
  }
  const remember = (next: unknown) => Bun.write(path.join(tool.project, "records.json"), JSON.stringify(next))
  return { provider, tool, work, summaries, compact, remember }
}

/** The blocks of facts that a request carries. */
const facts = (request: FakeProvider.Request) =>
  (request.body.messages ?? [])
    .map((message) => FakeProvider.textOf(message.content))
    .filter((text) => text.startsWith("<session-facts>"))

const everything = {
  compaction_facts: { enabled: true },
  log: { enabled: true },
  checks: { mode: "report" },
  decision: { chain: ["test/test-decision"] },
  memory: { enabled: true },
}

test("after a summary the model gets the recorded facts, once, and again after the next one", async () => {
  const { tool, work, summaries, compact, remember } = await start(everything)
  const session = await tool.createSession({ title: "Facts" })
  await tool.prompt(session, "one")
  expect(facts(work()[0]!)).toEqual([])
  await compact(session)
  expect(summaries().length).toBeGreaterThan(0)

  await tool.prompt(session, "two")
  const [block, ...rest] = facts(work().at(-1)!)
  expect(rest).toEqual([])
  expect(block).toContain("- src/CHANGED.ts")
  expect(block).toContain("- CHECK-COMMAND (failed, exit 2)")
  expect(block).toContain("- wrote: USER-WORDS keep the old API")
  expect(block).toContain("- OPEN-TASK write the docs")
  const sent = work()
    .at(-1)!
    .body.messages!.map((message) => FakeProvider.textOf(message.content))
  expect(sent.indexOf(block!)).toBeLessThan(sent.indexOf("two"))
  expect(await Bun.file(path.join(tool.project, "flushed.txt")).text()).toContain(session)

  // The message is part of the history, so the next request starts with the same text.
  await remember(records("src/LATER.ts"))
  await tool.prompt(session, "three")
  expect(facts(work().at(-1)!)).toEqual([block!])

  const before = summaries().length
  await compact(session)
  expect(summaries().length).toBeGreaterThan(before)
  await tool.prompt(session, "four")
  const after = facts(work().at(-1)!)
  expect(after).toHaveLength(1)
  expect(after[0]).toContain("- src/LATER.ts")
  expect(after[0]).not.toContain("src/CHANGED.ts")
})

test("a summary in the middle of a task is followed by the facts in the very next request", async () => {
  const { provider, tool, work, summaries } = await start(everything)
  provider.script((request) => {
    if (request.kind === "summary") return { text: SUMMARY }
    if (request.kind !== "work") return { text: "Test title" }
    return work().length === 1
      ? { tools: [{ name: "read", input: { path: "note.txt" } }], usage: { input: 99_000 } }
      : { text: "done" }
  })
  await tool.prompt(await tool.createSession({ title: "Long" }), "read the note")
  expect(summaries().length).toBeGreaterThan(0)
  const next = work().find((request) => request.index > summaries()[0]!.index)!
  expect(facts(next)).toHaveLength(1)
  expect(facts(next)[0]).toContain("src/CHANGED.ts")
})

test("with the real log, a file changed in the running turn is in the facts of a summary inside it", async () => {
  const { provider, tool, work, summaries } = await start(
    { compaction_facts: { enabled: true }, log: { enabled: true } },
    "real",
  )
  provider.script((request) => {
    if (request.kind === "summary") return { text: SUMMARY }
    if (request.kind !== "work") return { text: "Test title" }
    return work().length === 1
      ? { tools: [{ name: "write", input: { path: "src/new.ts", content: "new" } }], usage: { input: 99_000 } }
      : { text: "done" }
  })
  await tool.prompt(await tool.createSession({ title: "Edit" }), "write the file")
  expect(summaries().length).toBeGreaterThan(0)
  const next = work().find((request) => request.index > summaries()[0]!.index)!
  expect(facts(next).join()).toContain("Files changed:\n- src/new.ts")
})

test("with the real checks, a failed check is still a fact after its repair was interrupted", async () => {
  const { provider, tool, work, compact } = await start(
    {
      compaction_facts: { enabled: true },
      log: { enabled: true },
      checks: { mode: "return", quick: ["exit 3"], full: ["exit 0"] },
    },
    "real",
  )
  const session = await tool.createSession({ title: "Repair" })
  provider.script(async (request) => {
    if (request.kind === "summary") return { text: SUMMARY }
    if (request.kind !== "work") return { text: "Test title" }
    if (work().length === 1) return { tools: [{ name: "write", input: { path: "new.ts", content: "new" } }] }
    if (work().length !== 3) return { text: "done" }
    // The third request is the repair.
    await tool.api("POST", `/api/session/${session}/interrupt`)
    return { text: "too late" }
  })
  await tool.prompt(session, "write the file")
  expect(work()).toHaveLength(3)
  const receipts = async () => {
    const folder = path.join(tool.project, ".lean/sessions")
    const files = await Array.fromAsync(new Bun.Glob("*.jsonl").scan({ cwd: folder, absolute: true }))
    // A listed file can be gone, since it gets its final name with the title: then the loop below looks again.
    const texts = await Promise.all(files.map((file) => Bun.file(file).text())).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
        return []
      },
    )
    return texts.join("").match(/"state":"not_run"/g)
  }
  while (!(await receipts())) await Bun.sleep(50)
  await compact(session)
  await tool.prompt(session, "go on")
  expect(facts(work().at(-1)!).join()).toContain("Checks that fail:\n- exit 3 (failed, exit 3)")
})

test("nothing known: nothing is added after a summary", async () => {
  const { tool, work, summaries, compact } = await start(everything, {})
  const session = await tool.createSession({ title: "Empty" })
  await tool.prompt(session, "one")
  await compact(session)
  await tool.prompt(session, "two")
  expect(summaries().length).toBeGreaterThan(0)
  expect(JSON.stringify(work().at(-1)!.body)).not.toContain("session-facts")
})

test("with the switch off, nothing is added and the memory is not asked to read", async () => {
  const { tool, work, summaries, compact } = await start({ ...everything, compaction_facts: { enabled: false } })
  const session = await tool.createSession({ title: "Off" })
  await tool.prompt(session, "one")
  await compact(session)
  await tool.prompt(session, "two")
  expect(summaries().length).toBeGreaterThan(0)
  expect(JSON.stringify(work().at(-1)!.body)).not.toContain("session-facts")
  expect(await Bun.file(path.join(tool.project, "flushed.txt")).exists()).toBe(false)
})

test("with `before_compaction` off the memory is not asked to read", async () => {
  const { tool, summaries, compact } = await start({
    ...everything,
    memory: { enabled: true, triggers: { before_compaction: false } },
  })
  const session = await tool.createSession({ title: "Quiet" })
  await tool.prompt(session, "one")
  await compact(session)
  await tool.prompt(session, "two")
  expect(summaries().length).toBeGreaterThan(0)
  expect(await Bun.file(path.join(tool.project, "flushed.txt")).exists()).toBe(false)
})

/** Runs the feature without the tool: `hooks` are those registered now, `services` what it gives to the others. */
const alone = Effect.fnUntraced(function* (value: Ref.Ref<unknown>, lines: Readonly<Record<string, unknown[]>> = {}) {
  const hooks: string[] = []
  const seen: { services?: Services } = {}
  const ctx = {
    session: {
      hook: (name: string) =>
        Effect.acquireRelease(
          Effect.sync(() => void hooks.push(name)),
          () => Effect.sync(() => void hooks.splice(hooks.indexOf(name), 1)),
        ),
    },
  }
  const host: Lean.Host = { allowances: () => Effect.succeed([]), changeFiles: () => Effect.succeed([]) }
  const runtime = yield* LeanRuntime.make({
    folders: { project: "/project", lean: "/project/.lean", data: "/data" },
    sources: Ref.get(value).pipe(Effect.map((value) => [{ scope: "user" as const, value }])),
    write: () => Effect.void,
    features: [
      {
        folder: "log",
        switch: "log",
        stage: "first",
        register: (lean) => {
          seen.services = lean.services
          return lean.provide("log", {
            ...INERT.log,
            lines: (session) => Effect.succeed((lines[session] ?? []) as LeanLines.Line[]),
          })
        },
      },
      { ...LeanFeatures.ALL.find((feature) => feature.folder === "compaction")!, stage: "first" },
    ],
  })
  yield* runtime.run("first", ctx as never, host)
  return { runtime, hooks, services: seen.services! }
})

test("with the switch off nothing is registered, and switching it off takes everything away", () =>
  Effect.gen(function* () {
    const value = yield* Ref.make<unknown>({ log: { enabled: true } })
    const { runtime, hooks, services } = yield* alone(value)
    expect(hooks).toEqual([])
    expect(services.compaction).toBe(INERT.compaction)

    yield* Ref.set(value, { log: { enabled: true }, compaction_facts: { enabled: true } })
    yield* runtime.refresh
    while (hooks.length < 2) yield* Effect.sleep("5 millis")
    expect(hooks.toSorted()).toEqual(["compaction", "experimental.step"])
    expect(services.compaction).not.toBe(INERT.compaction)

    yield* Ref.set(value, { log: { enabled: true } })
    yield* runtime.refresh
    while (hooks.length || services.compaction !== INERT.compaction) yield* Effect.sleep("5 millis")
  }).pipe(Effect.scoped, Effect.runPromise))

test("files changed by subagents of subagents are facts too, and a loop in the records ends", () =>
  Effect.gen(function* () {
    const agent = (child: string) => line({ kind: "agent", child, prompt: "" })
    const edit = (at: number, file: string) => line({ kind: "system", event: "files_changed", at, files: [file] })
    const value = yield* Ref.make<unknown>({ log: { enabled: true }, compaction_facts: { enabled: true } })
    const { services } = yield* alone(value, {
      top: [edit(1, "top.ts"), agent("child")],
      child: [edit(2, "child.ts"), agent("grandchild")],
      grandchild: [edit(3, "grandchild.ts"), agent("top"), agent("child")],
    })
    expect((yield* services.compaction.facts("top")).changedFiles).toEqual(["top.ts", "child.ts", "grandchild.ts"])
  }).pipe(Effect.scoped, Effect.runPromise))
