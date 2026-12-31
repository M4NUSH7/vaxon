import { expect, test } from "bun:test"
import { Effect } from "effect"
import type { Lean } from "../../lean"
import type { Line } from "../../lines"
import { LeanServices } from "../../services"
import type { Access } from "../source"
import { LeanAskLog } from "./log"

const common = (session: string, id: string) => ({
  v: 1 as const,
  id,
  seq: 1,
  session,
  task: 1,
  attempt: 1,
  agent: "build",
  name: "shell",
  at: Date.UTC(2026, 0, 2),
  status: "ok" as const,
})

const shell = (session: string, id: string, input: string, output: string): Line => ({
  ...common(session, id),
  kind: "tool",
  input,
  output,
})

/** A log service made by hand; the sessions are given oldest first, as the real one does. */
function make(sessions: Readonly<Record<string, readonly Line[]>>, refused: readonly string[] = [], memory = true) {
  const read: string[] = []
  const summaries = Object.keys(sessions).map((id, index) => ({
    id,
    file: `sessions/${id}.jsonl`,
    title: id,
    startedAt: index,
    configHash: "",
    harness: "",
    costUsd: 0,
    listUsd: 0,
    tokens: 0,
    agents: 0,
    failures: 0,
    timeouts: 0,
  }))
  const access: Access = {
    session: "ses_now",
    agent: "build",
    mayRead: (file) => Effect.succeed(!refused.includes(file)),
  }
  const services = {
    ...LeanServices.INERT,
    log: {
      ...LeanServices.INERT.log,
      sessions: () => Effect.succeed(summaries),
      lines: (session: string) =>
        Effect.sync(() => {
          read.push(session)
          return sessions[session] ?? []
        }),
    },
  }
  const rules = memory ? [] : [{ action: "memory", resource: "*", effect: "deny" as const }]
  const ctx = {
    agent: { get: () => Effect.succeed({ data: { permissions: rules } }) },
    session: { get: () => Effect.succeed({}) },
  } as unknown as Lean["ctx"]
  const source = LeanAskLog.log({ services, ctx }, access)
  return { source, read, find: (queries: string[], path?: string) => Effect.runPromise(source.find(queries, path)) }
}

test("finds the failure of an older session, one row per field", async () => {
  const log = make({
    ses_old: [
      shell("ses_old", "l1", "ls", "fine"),
      {
        ...common("ses_old", "l2"),
        kind: "tool",
        input: "bun run migrate",
        output: "first row\nmigration exploded",
        exit: 3,
        files: ["migrate.ts"],
        status: "failed",
      },
    ],
    ses_new: [shell("ses_new", "l3", "ls", "fine")],
  })
  expect(log.source.name).toBe("log")
  expect(log.source.holds).toBe(
    "what happened in earlier and current sessions: messages, tool calls, failures, checks, decisions and cost",
  )
  const found = await log.find(["why did the migration fail"])
  expect(log.read).toEqual(["ses_new", "ses_old"])
  expect(found.notSearched).toEqual([])
  expect(found.passages).toEqual([
    {
      ref: "log:ses_old/l2",
      firstLine: 1,
      text: [
        "kind: tool",
        "name: shell",
        "status: failed",
        "agent: build",
        "at: 2026-01-02T00:00:00.000Z",
        "input: bun run migrate",
        "exit: 3",
        "files: migrate.ts",
        "output: first row",
        "migration exploded",
      ].join("\n"),
    },
  ])
})

test("reads the newest 50 sessions and says how many were left out", async () => {
  const names = Array.from({ length: 53 }, (_, i) => `ses_${i}`)
  const log = make(Object.fromEntries(names.map((name) => [name, [shell(name, "l", "budget", "")]])))
  const found = await log.find(["budget"])
  expect(log.read).toEqual(names.toReversed().slice(0, 50))
  expect(found.notSearched).toEqual(["log: 3 older sessions"])
  expect(found.passages).toHaveLength(20)
  expect(found.passages[0].ref).toBe("log:ses_52/l")
})

test("a session id among the words searches only that session, however old", async () => {
  const names = Array.from({ length: 53 }, (_, i) => `ses_${i}`)
  const log = make(Object.fromEntries(names.map((name) => [name, [shell(name, "l", "budget", "")]])))
  const found = await log.find(["what about the budget in log:ses_1/l?"])
  expect(log.read).toEqual(["ses_1"])
  expect(found.passages.map((passage) => passage.ref)).toEqual(["log:ses_1/l"])
  expect(found.notSearched).toEqual([])
  expect((await log.find(["ses_1"])).passages.map((passage) => passage.ref)).toEqual(["log:ses_1/l"])
})

test("a session whose file may not be read is not read and is named", async () => {
  const log = make({ ses_a: [shell("ses_a", "l", "budget", "")], ses_b: [shell("ses_b", "l", "budget", "")] }, [
    ".lean/sessions/ses_a.jsonl",
  ])
  const found = await log.find(["budget"])
  expect(log.read).toEqual(["ses_b"])
  expect(found.passages.map((passage) => passage.ref)).toEqual(["log:ses_b/l"])
  expect(found.notSearched).toEqual(["log:ses_a: may not be read"])
})

test("a path narrows to the lines that name it", async () => {
  const log = make({
    ses_a: [shell("ses_a", "l1", "edit src\\a.ts budget", ""), shell("ses_a", "l2", "edit src/b.ts budget", "")],
  })
  expect((await log.find(["budget"], "./src/a.ts")).passages.map((passage) => passage.ref)).toEqual(["log:ses_a/l1"])
})

test("the output of a tool is shown to the agent and session it belongs to, or when every file it names may be read", async () => {
  const line = (session: string, id: string, rest: Partial<Extract<Line, { kind: "tool" }>> = {}): Line => ({
    ...common(session, id),
    kind: "tool",
    input: "budget",
    output: "SECRET",
    detail: "SECRET",
    ...rest,
  })
  const log = make(
    {
      ses_now: [line("ses_now", "own"), line("ses_now", "other", { agent: "scout" })],
      ses_old: [
        line("ses_old", "unnamed"),
        line("ses_old", "allowed", { files: ["a.ts"] }),
        line("ses_old", "refused", { files: ["a.ts", "b.ts"] }),
        line("ses_old", "written", { name: "write", input: "SECRET", output: "budget" }),
      ],
    },
    ["b.ts"],
  )
  const { passages } = await log.find(["budget"])
  const shown = passages.filter((passage) => passage.text.includes("SECRET")).map((passage) => passage.ref)
  expect(shown.toSorted()).toEqual(["log:ses_now/own", "log:ses_old/allowed"])
  const held = passages.filter((passage) => passage.note)
  expect(held.map((passage) => passage.ref).toSorted()).toEqual([
    "log:ses_now/other",
    "log:ses_old/refused",
    "log:ses_old/unnamed",
  ])
  for (const passage of held)
    expect(passage.note).toBe("output: not shown, it may hold a file that this agent may not read")
})

test("the call that asks is not its own answer", async () => {
  const call: Line = { ...common("ses_now", "l1"), name: "ask", status: "running", kind: "tool", input: "budget" }
  const log = make({ ses_now: [call, shell("ses_now", "l2", "budget", "")] })
  expect((await log.find(["budget"])).passages.map((passage) => passage.ref)).toEqual(["log:ses_now/l2"])
})

test("a question without a word to search for says that nothing was searched", async () => {
  const log = make({ ses_a: [shell("ses_a", "l", "budget", "")] })
  const found = await log.find(["is 42 ok"])
  expect(log.read).toEqual([])
  expect(found.notSearched).toEqual(["log: the question has no word of 3 letters or more"])
})

test("every kind of line shows its readable fields and no hashes", async () => {
  const line = <K extends Line["kind"]>(kind: K) => ({ ...common("s", kind), kind, detail: "zebra" })
  const log = make({
    s: [
      { ...line("user"), text: "please build" },
      { ...line("model"), purpose: "work", model: "p/m", costUsd: 0.25, systemHash: "h4sh", error: "overloaded" },
      {
        ...line("decision"),
        point: "route",
        question: "which model",
        questionSet: "h4sh",
        inputHash: "h4sh",
        options: [
          { value: "p/a", weight: 0.9 },
          { value: "p/b", weight: 0.1, excluded: "too dear" },
        ],
        attempts: [],
        answeredBy: "p/d",
        source: "decision",
        rule: "cheapest",
        chosen: "p/a",
        outcome: { verdict: "wrong", why: "red" },
      },
      { ...line("agent"), child: "ses_child", prompt: "look", result: "seen" },
      { ...line("approval"), action: "edit", resource: "a.ts", answer: "once", by: "user" },
      { ...line("check"), command: "bun test", level: "full", exit: 1, afterLastChange: true, output: "1 fail" },
      { ...line("memory"), op: "reject", facts: ["m1", "m2"], reason: "repeat" },
      { ...line("stop"), reason: "limit", limit: "minutes", used: "31" },
      { ...line("feature"), feature: "output", before: 900, after: 100, basis: "counted" },
      {
        ...line("system"),
        event: "receipt",
        configHash: "h4sh",
        git: { branch: "topic", commit: "c0ffee", dirty: false },
        files: ["a.ts"],
        receipt: {
          verdict: "UNPROVEN",
          checks: [{ command: "bun test", level: "full", state: "failed", exit: 1 }],
          weakened: ["b.test.ts"],
          why: "still red",
        },
      },
    ],
  })
  const found = await log.find(["zebra"])
  const rows = (kind: string) => found.passages.find((passage) => passage.ref === `log:s/${kind}`)?.text.split("\n")
  expect(rows("user")).toContain("text: please build")
  expect(rows("model")).toEqual(expect.arrayContaining(["model: p/m", "cost: 0.25 USD", "error: overloaded"]))
  expect(rows("decision")).toEqual(
    expect.arrayContaining([
      "question: which model",
      "options: p/a 0.9, p/b 0.1 (excluded: too dear)",
      "chosen: p/a",
      "outcome: wrong, red",
    ]),
  )
  expect(rows("agent")).toEqual(expect.arrayContaining(["child: ses_child", "prompt: look", "result: seen"]))
  expect(rows("approval")).toEqual(expect.arrayContaining(["action: edit", "resource: a.ts", "answer: once"]))
  expect(rows("check")).toEqual(expect.arrayContaining(["command: bun test", "exit: 1", "output: 1 fail"]))
  expect(rows("memory")).toEqual(expect.arrayContaining(["op: reject", "facts: m1, m2", "reason: repeat"]))
  expect(rows("stop")).toEqual(expect.arrayContaining(["reason: limit", "limit: minutes", "used: 31"]))
  expect(rows("feature")).toEqual(expect.arrayContaining(["feature: output", "before: 900", "after: 100"]))
  expect(rows("system")).toEqual(
    expect.arrayContaining([
      "event: receipt",
      "git: topic c0ffee",
      "files: a.ts",
      "verdict: UNPROVEN, still red",
      "checks: bun test failed",
      "weakened: b.test.ts",
    ]),
  )
  for (const passage of found.passages) expect(passage.text).not.toContain("h4sh")
})

const HINT = 'Memory already holds: fact_1 decision "The zebra". Read with ask refs [fact_1].'

/** Every way in which a remembered fact stands in the log, and two lines that hold none of it. */
const remembered = (): Line[] => {
  const call = (id: string, name: string, output: string): Line => ({
    ...common("ses_old", id),
    name,
    kind: "tool",
    input: "where",
    output,
    files: ["README.md"],
  })
  return [
    { ...common("ses_old", "own"), name: "memory", kind: "memory", op: "reject", facts: [], detail: "zebra" },
    call("tool", "memory", "1. zebra"),
    call("asked", "ask", "sure, weight 0.95, source memory\nmemory:fact_1:1-2\n1: zebra\n2: mark: use"),
    call("logged", "ask", "sure, weight 0.95, source log\nlog:ses_a/l1:8\n8: zebra"),
    call("cut", "ask", "sure, weight 0.95\n[...]\n3: zebra"),
    call("docs", "ask", "sure, weight 0.95, source docs\nREADME.md:1\n1: giraffe"),
    { ...common("ses_old", "typed"), name: "user", kind: "user", text: `fix the giraffe\n\n${HINT}` },
  ]
}

test("an agent without memory is shown nothing of the memory, and is told how many lines were left out", async () => {
  const log = make({ ses_old: remembered() }, [], false)
  const found = await log.find(["zebra"])
  expect(found.passages).toEqual([])
  expect(found.notSearched).toEqual(["log: 6 lines with what the memory said: this agent has no memory"])
  const rest = await log.find(["giraffe"])
  expect(rest.passages.map((passage) => passage.ref).toSorted()).toEqual(["log:ses_old/docs", "log:ses_old/typed"])
  expect(rest.passages.find((passage) => passage.ref === "log:ses_old/typed")?.text).toEndWith("text: fix the giraffe")
  expect(rest.notSearched).toEqual(found.notSearched)
})

test("an agent with memory is shown every line of the memory", async () => {
  const log = make({ ses_old: remembered() })
  const found = await log.find(["zebra"])
  expect(found.passages.map((passage) => passage.ref).toSorted()).toEqual(
    ["asked", "cut", "logged", "own", "tool", "typed"].map((id) => `log:ses_old/${id}`),
  )
  expect(found.notSearched).toEqual([])
})
