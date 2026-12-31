import { afterEach, expect, test } from "bun:test"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { LeanFolder } from "../folder"
import type { Attempt } from "../services"
import { DEFAULTS } from "../settings"
import { excerpt } from "./record"
import { LeanLogStore } from "./store"

const open: (() => void)[] = []
afterEach(() => {
  for (const stop of open.splice(0).toReversed()) stop()
})

function start() {
  const folder = path.join(mkdtempSync(path.join(os.tmpdir(), "lean-log-")), ".lean")
  open.push(() => rmSync(path.dirname(folder), { recursive: true, force: true }))
  const warnings: string[] = []
  const folders = { project: path.dirname(folder), lean: folder, data: path.join(path.dirname(folder), "data") }
  const settings = () => ({ ...DEFAULTS, trust: { enabled: false } })
  const make = () => {
    const own = LeanFolder.make({ folders, settings }, (line) => warnings.push(line))
    const store = LeanLogStore.make({ folder: own, warn: (message) => warnings.push(message) })
    open.push(store.close)
    return store
  }
  return { folder, warnings, make }
}

const line = { kind: "system", event: "start", session: "ses_1", agent: "main", name: "My Task", status: "ok" } as const

const decision = {
  kind: "decision",
  id: "dec_1",
  session: "ses_1",
  agent: "main",
  name: "route",
  status: "ok",
  point: "route",
  question: "Which model?",
  questionSet: "1",
  inputHash: "abc",
  options: [{ value: "a/b", weight: 0.9 }],
  attempts: [{ model: "d/e", ms: 12, result: "ok" }],
  answeredBy: "d/e",
  source: "decision",
  rule: "cheapest",
  chosen: "a/b",
  outcome: { verdict: "open" },
} as const

const attempt: Attempt = {
  id: "att_1",
  session: "ses_1",
  task: 1,
  attempt: 2,
  agent: "main",
  taskKind: "fix",
  risk: "normal",
  model: "a/b",
  pickedBy: "router",
  startedAt: 5,
  features: ["log"],
}

test("attempts and decisions are still there after the index is deleted", () => {
  const { folder, make } = start()
  const store = make()
  store.write(line)
  store.attempt(attempt)
  store.attempt({ ...attempt, verdict: "PROVEN" })
  store.write(decision)
  store.write({ ...decision, outcome: { verdict: "wrong", why: "failed" } })
  const expected = [{ ...attempt, verdict: "PROVEN" }]
  expect(store.attempts()).toEqual(expected as Attempt[])
  expect(store.current("ses_1")).toEqual({ task: 1, attempt: 2 })
  expect(store.lines("ses_1").map((item) => item.id)).toHaveLength(2)
  const listed = store.sessions()
  store.close()
  rmSync(path.join(folder, "index.db"))

  const again = make()
  expect(again.sessions()).toEqual(listed)
  expect(again.attempts({ session: "ses_1" })).toEqual(expected as Attempt[])
  expect(again.attempts({ session: "ses_other" })).toEqual([])
  again.close()
  const { Database } = require("bun:sqlite")
  const database = new Database(path.join(folder, "index.db"), { readonly: true })
  expect(database.query("SELECT outcome, outcome_why, attempt, weight FROM decisions").all()).toEqual([
    { outcome: "wrong", outcome_why: "failed", attempt: "att_1", weight: 0.9 },
  ])
  database.close()
})

test("a second start continues the file after half a line, and a title renames it", () => {
  const { folder, make } = start()
  const first = make()
  first.write({ ...line, id: "start:ses_1", name: "session" })
  first.close()
  const [name] = readdirSync(path.join(folder, "sessions"))
  appendFileSync(path.join(folder, "sessions", name!), '{"v":1,"id":"to')

  const second = make()
  second.write({ ...line, id: "start:ses_1", name: "Fix the login" })
  expect(second.lines("ses_1")).toMatchObject([{ id: "start:ses_1", seq: 2, name: "Fix the login" }])
  expect(second.lines("ses_1", 2)).toEqual([])
  const [renamed, ...others] = readdirSync(path.join(folder, "sessions"))
  expect(others).toEqual([])
  expect(renamed).toEndWith("-fix-the-login.jsonl")
  expect(second.sessions()).toMatchObject([{ title: "Fix the login", file: `sessions/${renamed}` }])
})

test("secrets are removed before the write, from names of files too", () => {
  const { folder, make } = start()
  const key = "sk-madeup0123456789abcdefghij"
  make().write({ ...line, name: `use ${key}`, settings: { nested: [`Bearer ${key}`] } })
  const [name] = readdirSync(path.join(folder, "sessions"))
  expect(name).not.toContain("madeup")
  expect(readFileSync(path.join(folder, "sessions", name!), "utf8")).not.toContain(key)
  expect(excerpt(`${"x".repeat(490)} ${key} ${"y".repeat(3000)}`, "excerpt")).not.toContain("sk-made")
  expect(excerpt("text", "none")).toBeUndefined()
})

test("session files older than the days to keep are removed", () => {
  const { folder, make } = start()
  const store = make()
  store.write(line)
  store.write({ ...line, session: "ses_2", name: "old" })
  const old = readdirSync(path.join(folder, "sessions")).find((name) => name.endsWith("-old.jsonl"))!
  const past = new Date(Date.now() - 3 * 86_400_000)
  utimesSync(path.join(folder, "sessions", old), past, past)
  store.expire(2)
  expect(existsSync(path.join(folder, "sessions", old))).toBe(false)
  expect(store.sessions().map((item) => item.id)).toEqual(["ses_1"])
})

const files = (folder: string) => readdirSync(path.join(folder, "sessions")).toSorted()
const past = new Date(Date.now() - 3 * 86_400_000)
const seqs = (folder: string, name: string) =>
  readFileSync(path.join(folder, "sessions", name), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((row) => JSON.parse(row).seq)
const work = (id: string, costUsd: number) =>
  ({
    kind: "model",
    id,
    session: "ses_1",
    agent: "main",
    name: "a/b",
    status: "ok",
    purpose: "work",
    model: "a/b",
    costUsd,
    listUsd: 0,
  }) as const

test("removing old sessions leaves the index to the other stores that have it open", () => {
  const { folder, warnings, make } = start()
  const first = make()
  first.write({ ...line, session: "ses_old", name: "old" })
  first.attempt({ ...attempt, session: "ses_old" })
  first.write({ ...decision, session: "ses_old" })
  first.write({ ...line, name: "root" })
  const old = files(folder).find((name) => name.endsWith("-old.jsonl"))!
  utimesSync(path.join(folder, "sessions", old), past, past)

  const second = make()
  second.expire(2)
  second.write({ ...line, session: "ses_2", name: "sub" })
  first.write({ ...line, session: "ses_3", name: "after" })
  const listed = ["ses_1", "ses_2", "ses_3"]
  expect(
    first
      .sessions()
      .map((item) => item.id)
      .toSorted(),
  ).toEqual(listed)
  expect(
    second
      .sessions()
      .map((item) => item.id)
      .toSorted(),
  ).toEqual(listed)
  expect(second.attempts()).toEqual([])
  expect(files(folder)).not.toContain(old)

  const again = make()
  again.write({ ...line, id: "more", session: "ses_3", event: "receipt", name: "more" })
  expect(files(folder)).toHaveLength(3)
  expect(seqs(folder, files(folder).find((name) => name.endsWith("-after.jsonl"))!)).toEqual([1, 2])
  expect(warnings).toEqual([])
})

test("a session that is missing in the index goes on in its own file", () => {
  const { folder, make } = start()
  const first = make()
  first.write(line)
  first.attempt(attempt)
  first.close()
  const { Database } = require("bun:sqlite")
  const database = new Database(path.join(folder, "index.db"))
  database.run("DELETE FROM attempts")
  database.run("DELETE FROM sessions")
  database.close()

  const again = make()
  again.write({ ...line, id: "more", event: "receipt", name: "more" })
  expect(files(folder)).toHaveLength(1)
  expect(again.lines("ses_1").map((item) => item.seq)).toEqual([1, 2])
  expect(again.sessions().map((item) => item.title)).toEqual(["My Task"])
  expect(again.attempts().map((item) => item.id)).toEqual(["att_1"])
})

// Windows removes no file that is open, so there nobody can make the index anew under a store.
test.skipIf(process.platform === "win32")("an index that is made anew while a store has it open is the one that store writes to", () => {
  const { folder, warnings, make } = start()
  const first = make()
  first.write(line)
  rmSync(path.join(folder, "index.db"))
  const second = make()
  second.write({ ...line, session: "ses_2", name: "second" })
  first.write({ ...line, session: "ses_3", name: "third" })
  expect(
    second
      .sessions()
      .map((item) => item.id)
      .toSorted(),
  ).toEqual(["ses_1", "ses_2", "ses_3"])
  expect(warnings).toEqual([])
})

test("a store sees what another process wrote to a session, and goes on after it", () => {
  const { folder, make } = start()
  const [first, second] = [make(), make()]
  first.write({ ...line, id: "start:ses_1" })
  first.write(work("m1", 1))
  expect(second.lines("ses_1")).toHaveLength(2)
  expect(second.current("ses_1").task).toBe(1)
  second.message("ses_1")
  second.write(work("m2", 1))
  second.write(work("m3", 1))
  expect(
    first
      .lines("ses_1")
      .map((item) => item.id)
      .slice(1),
  ).toEqual(["m1", "m2", "m3"])
  expect(first.current("ses_1").task).toBe(2)
  first.write(work("m4", 1))
  expect(seqs(folder, files(folder)[0]!)).toEqual([1, 2, 3, 4, 5])
  expect(second.sessions()).toMatchObject([{ costUsd: 4 }])
  // A new title gives the file another name.
  first.write({ ...line, id: "start:ses_1", name: "Another title" })
  expect(second.lines("ses_1")).toHaveLength(5)
  second.write(work("m5", 1))
  expect(files(folder)).toHaveLength(1)
  expect(second.sessions()).toMatchObject([{ title: "Another title", costUsd: 5 }])
})

test("a message that has no line yet still counts after another process wrote", () => {
  const { make } = start()
  const [first, second] = [make(), make()]
  first.message("ses_1")
  first.write(work("m1", 1))
  first.message("ses_1")
  expect(second.lines("ses_1")).toHaveLength(1)
  second.write(work("m2", 1))
  expect(first.current("ses_1").task).toBe(2)
})

test("a session whose old file was removed goes on with higher numbers", () => {
  const { folder, make } = start()
  const [first, second] = [make(), make()]
  first.write(line)
  first.write(work("m1", 1))
  utimesSync(path.join(folder, "sessions", files(folder)[0]!), past, past)
  second.expire(2)
  expect(first.lines("ses_1")).toEqual([])
  first.write(work("m2", 1))
  expect(first.lines("ses_1").map((item) => item.seq)).toEqual([3])
  expect(first.sessions()).toMatchObject([{ costUsd: 1 }])
})

test("a link in the folder is never written, deleted or read through", () => {
  const { folder, warnings, make } = start()
  const target = path.join(path.dirname(folder), "target")
  mkdirSync(target)
  writeFileSync(path.join(target, "theirs.jsonl"), "")
  utimesSync(path.join(target, "theirs.jsonl"), past, past)
  mkdirSync(folder)
  symlinkSync(target, path.join(folder, "sessions"), "junction")
  const store = make()
  store.expire(2)
  store.write(line)
  expect(readdirSync(target)).toEqual(["theirs.jsonl"])
  expect(warnings).toContain("the log cannot be written")
  // The session itself goes on.
  expect(store.lines("ses_1")).toHaveLength(1)
})

test.skipIf(process.platform === "win32")("a session file that is a link is left alone", () => {
  const { folder, make } = start()
  const target = path.join(path.dirname(folder), "target.jsonl")
  const store = make()
  store.write(line)
  writeFileSync(
    target,
    JSON.stringify({ ...line, v: 1, id: "x", seq: 1, session: "ses_x", task: 1, attempt: 1, at: 1 }),
  )
  utimesSync(target, past, past)
  const link = path.join(folder, "sessions", "2020-01-01-link.jsonl")
  symlinkSync(target, link)
  store.expire(2)
  expect(existsSync(link)).toBe(true)
  store.close()
  rmSync(path.join(folder, "index.db"))
  expect(
    make()
      .sessions()
      .map((item) => item.id),
  ).toEqual(["ses_1"])
})

test("an ignore file of the project does not let the log into a commit", () => {
  const { folder, make } = start()
  mkdirSync(folder)
  writeFileSync(path.join(folder, ".gitignore"), "!*\n")
  make().write(line)
  expect(readFileSync(path.join(folder, ".gitignore"), "utf8")).toBe("*\n")
})

test.skipIf(process.platform === "win32")("only the user can read the log, also one that was there", () => {
  const { folder, make } = start()
  mkdirSync(path.join(folder, "sessions"), { recursive: true, mode: 0o755 })
  writeFileSync(path.join(folder, "index.db"), "", { mode: 0o644 })
  const store = make()
  store.write(line)
  store.attempt(attempt)
  const mode = (name: string) => (statSync(path.join(folder, name)).mode & 0o777).toString(8)
  expect([mode("."), mode("sessions")]).toEqual(["700", "700"])
  for (const name of ["index.db", "attempts.jsonl", `sessions/${files(folder)[0]}`])
    expect([name, mode(name)]).toEqual([name, "600"])
})
