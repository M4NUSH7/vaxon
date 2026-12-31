import { afterEach, expect, spyOn, test } from "bun:test"
import childProcess from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync } from "node:fs"
import { appendFile, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Vaxon } from "@vaxon/client/promise"
import { events, fmtDate } from "../page/app/data"
import { LeanPageLink } from "../src/commands/page"
import type { Line } from "../src/lines"
import { summary } from "../src/log/store"
import { DEFAULTS } from "../src/settings"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"
import type { Tui } from "../src/tui"
import type { Seed } from "./fixture/page/log"
import type { Written } from "./fixture/page/real"

const page = path.join(import.meta.dir, "../page")
const open: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

const HOSTILE = `<img src=x onerror="document.title='broken in'"><script>alert(1)</script>`

/** Starts the tool with a stand-in for the log, which the page reads through the contract only. */
async function start(
  lean: unknown,
  seed: Seed = {},
  {
    preload = "log.ts",
    env = {},
    files = {},
  }: { preload?: string; env?: Record<string, string>; files?: Record<string, string> } = {},
) {
  const provider = FakeProvider.start()
  open.push(provider.stop)
  const folder = await mkdtemp(path.join(os.tmpdir(), "vaxon-page-"))
  open.push(() => rm(folder, { recursive: true, force: true }))
  const file = path.join(folder, "seed.json")
  await Bun.write(file, JSON.stringify(seed))
  const tool = await TestTool.start({
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: provider.settings(["test-model"], ["test-decision"]) },
      ...(lean === undefined ? {} : { lean }),
    },
    preload: path.join(import.meta.dir, "fixture/page", preload),
    env: { LEAN_TEST_SEED: file, ...env },
    files,
  })
  open.push(tool.stop)
  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  const rpc = async (method: string, input: unknown) =>
    (await tool.api("POST", `/api/rpc/vaxon.lean/${method}?${at}`, { input })).output
  await until(() => rpc("settings", {}).catch(() => undefined), Boolean)
  const signedIn = { authorization: `Basic ${btoa(`vaxon:${tool.password}`)}` }
  const get = (route: string, headers: Record<string, string> = {}) => fetch(new URL(route, tool.url), { headers })
  const data = async (route: string) => (await get(`/api/observability/${route}`, signedIn)).json()
  return { provider, tool, rpc, get, data, signedIn }
}

async function until<A>(read: () => Promise<A> | A, done: (value: A) => boolean) {
  const end = Date.now() + 15_000
  while (true) {
    const value = await read()
    if (done(value) || Date.now() > end) return value
    await Bun.sleep(50)
  }
}

/** Runs a part of the page in a process of its own and returns what it prints. */
async function script(file: string, args: readonly string[] = [], input = "") {
  const child = Bun.spawn(
    [process.execPath, "--no-install", path.join(import.meta.dir, "fixture/page", file), ...args],
    {
      cwd: page,
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [html, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect([code, errors]).toEqual([0, ""])
  return html
}

/** The HTML the page shows for this data. */
const draw = (start: unknown) => script("render.mjs", [], JSON.stringify(start))
/** The words of that HTML. */
const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replaceAll("&#x27;", "'")

/** Reads the live stream and keeps what arrives. */
async function follow(url: string, headers: Record<string, string>) {
  const response = await fetch(new URL("/api/observability/live", url), { headers })
  expect(response.status).toBe(200)
  const seen = { messages: [] as any[], ended: false }
  void (async () => {
    const decoder = new TextDecoder()
    let rest = ""
    for await (const chunk of response.body!) {
      const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n")
      rest = parts.pop()!
      seen.messages.push(...parts.filter(Boolean).map((part) => JSON.parse(part)))
    }
    seen.ended = true
  })().catch(() => (seen.ended = true))
  open.push(async () => void (await response.body?.cancel().catch(() => undefined)))
  return seen
}

const line = (id: string, session: string, more: Record<string, unknown>) =>
  ({
    v: 1,
    id,
    seq: 1,
    session,
    task: 1,
    attempt: 1,
    agent: "main",
    at: 1_700_000_000_000,
    took: 5,
    status: "ok",
    ...more,
  }) as never

const session = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  file: `${id}.jsonl`,
  title: `Title of ${id}`,
  startedAt: 1_700_000_000_000,
  durationMs: 60_000,
  configHash: "c",
  harness: "h",
  costUsd: 0.25,
  listUsd: 1.5,
  tokens: 1200,
  agents: 1,
  failures: 0,
  timeouts: 0,
  ...more,
})

const FACT = {
  id: "m1",
  category: "lesson",
  text: "Run the seed script first.",
  why: "Two runs failed",
  scope: "project",
  trust: "check",
  session: "ses_a",
  events: ["t1"],
  quote: "seed first",
  files: [],
  tags: [],
  validFrom: 1_700_000_000_000,
  decisionId: "d1",
  createdAt: 1_700_000_000_000,
} as const

test("a real session appears on the page as it runs and stays there, with its text shown as text", async () => {
  const { provider, tool, get, data, signedIn } = await start({
    log: { enabled: true },
    observability: { enabled: true },
  })
  const live = await follow(tool.url, signedIn)
  await until(
    () => live.messages.length,
    (count) => count > 0,
  )
  provider.script([
    { tools: [{ name: "execute", input: { code: `return ${JSON.stringify(HOSTILE)}` } }] },
    { text: "done", usage: { input: 1200, output: 34 } },
  ])
  const id = await tool.createSession({ title: "Fix the login page" })
  await tool.prompt(id, `Please look at ${HOSTILE}`)

  const overview = await data("overview")
  expect(overview.project.directory).toBe(tool.project)
  expect(overview.sessions).toMatchObject([{ id, title: "Fix the login page" }])
  const { lines } = await until(
    () => data(`lines?session=${id}`),
    (value) => value.lines.length > 3 && value.lines.every((item: any) => item.status === "ok"),
  )
  expect(lines.map((item: any) => item.kind)).toEqual(["user", "model", "tool", "model"])
  expect(lines[3].tokens).toMatchObject({ input: 1200, output: 34 })
  const arrived = () => live.messages.filter((message) => message.type === "line").map((message) => message.line)
  await until(arrived, (items) => lines.every((item: any) => items.some((other) => Bun.deepEquals(other, item))))
  expect(arrived()).toEqual(expect.arrayContaining(lines))
  expect(arrived().some((item) => item.id === lines[1].id && item.status === "running")).toBe(true)

  for (const tab of ["live", "session"]) {
    const html = await draw({ tab, overview, lines: { [id]: lines }, selected: id, opened: lines[0].id })
    expect(html).toContain("Fix the login page")
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")
    expect(html).not.toContain("<script>alert(1)")
    expect(html).not.toMatch(/<img[^>]*onerror/)
    expect(html).not.toMatch(/sample/i)
  }
  expect(await (await get("/observability")).text()).not.toContain("Fix the login page")
})

test("the page fits the real log and the real memory, and names the lines that are missing", async () => {
  const windows = [{ providerID: "plan", window: "weekly", used: 0.42, resetsAt: 1_700_000_000_000 }]
  const { provider, tool, rpc, data } = await start(
    {
      log: { enabled: true },
      decision: { chain: ["test/test-decision"] },
      // Its own questions would take the answer that is meant for the decision.
      memory: { enabled: true, triggers: { turn_end: false, every_minutes: 0, before_compaction: false } },
      observability: { enabled: true },
    },
    {},
    { preload: "real.ts", env: { LEAN_TEST_ALLOWANCES: JSON.stringify(windows) } },
  )
  provider.script(
    [
      { tools: [{ name: "execute", input: { code: "return 4000" } }] },
      { reasoning: "It is 4000.", text: "done", usage: { input: 1200, output: 34 } },
    ],
    [{ chances: { "test/cheap": 0.8, "test/strong": 0.3 } }],
  )
  const id = await tool.createSession({ title: "Find the port" })
  const message = "msg_0000000000typedmessage0001"
  await rpc("typed", { sessionID: id, messageID: message, text: "Which port?" })
  await tool.api("POST", `/api/session/${id}/prompt`, { id: message, text: "Which port?" })
  await tool.api("POST", `/api/experimental/session/${id}/wait`)
  await Bun.write(path.join(tool.project, "write"), id)
  const done = path.join(tool.project, "write.done")
  expect(await until(() => existsSync(done), Boolean)).toBe(true)
  const written: Written = JSON.parse(await readFile(done, "utf8"))

  const read = async (): Promise<Line[]> => (await data(`lines?session=${id}`)).lines
  const lines = await until(read, (items) => items.every((item) => item.status !== "running"))
  expect(lines.map((item) => item.kind)).toEqual(
    expect.arrayContaining(["system", "user", "model", "tool", "stop", "decision", "check", "memory"]),
  )
  const overview = await data("overview")
  expect(overview.sessions).toMatchObject([{ id, title: "Find the port", agents: 0 }])
  expect(overview.allowances).toEqual(windows)
  expect(overview.memory.facts).toBe(1)
  expect(overview.memory.list.find((fact: any) => fact.id === written.current)).not.toHaveProperty("endedAt")
  expect(overview.memory.list.find((fact: any) => fact.id === written.old).endedAt).toBeNumber()

  // One line per action has the number of its last line in the file, so jumps between these are no loss.
  const file = path.join(tool.project, ".lean", overview.sessions[0].file)
  const rows = (await Bun.file(file).text()).trim().split("\n")
  const stored = rows.map((row) => JSON.parse(row) as Line)
  expect(stored.map((row) => row.seq)).toEqual(rows.map((_, index) => index + 1))
  for (const item of lines) expect(item.seq).toBe(stored.findLast((row) => row.id === item.id)!.seq)
  const check = stored.filter((row) => row.id === written.check).map((row) => row.seq)
  expect(check).toHaveLength(2)
  expect(lines.find((item) => item.id === written.check)!.seq).toBe(check[1]!)
  expect(lines.length).toBeLessThan(rows.length)
  expect(overview.gaps).toEqual([])

  const show = async (tab: string, from = overview, more = {}) =>
    words(await draw({ tab, overview: from, lines: { [id]: lines }, selected: id, ...more }))
  const session = await show("session", overview, { opened: written.check })
  for (const text of ["Which port?", "bun run check", "The server listens on port 4000", "0 subagents"])
    expect(session).toContain(text)
  expect(session).toContain("No lines are missing from the log of this session.")
  // The time does not say which came first: a step and the one inside it can begin in the same millisecond.
  const same = lines.map((item) => ({ ...item, at: 1_700_000_000_000 }))
  expect(events(same, Date.now()).map((event) => event.id)).toEqual(lines.map((item) => item.id))
  expect(await show("cost")).toContain("plan, week 42% used")
  const memory = await show("memory")
  expect(memory).toContain("1 in force, 1 ended, 0 proposals rejected")
  expect(memory).toContain("No longer in force since")
  expect(await show("decisions")).toContain("Which model passes?")
  // The list counts the tokens of the reasoning, so the steps do too.
  const thought = lines.map((item) =>
    item.kind === "model" && item.tokens ? { ...item, tokens: { ...item.tokens, reasoning: 50 } } : item,
  )
  expect(events(thought, Date.now()).reduce((sum, event) => sum + event.tokens, 0)).toBe(
    summary(id, "", thought).tokens,
  )

  // Lost at the start, a stretch in the middle, and one row that a crash cut off.
  const kept = rows
    .filter((_, index) => ![0, 3, 4].includes(index))
    .map((row) => (row === rows[6] ? row.slice(0, 20) : row))
  await Bun.write(file, `${kept.join("\n")}\n`)
  const damaged = await data("overview")
  expect(damaged.gaps).toEqual([
    { session: id, from: 1, to: 1 },
    { session: id, from: 4, to: 5 },
    { session: id, from: 7, to: 7 },
  ])
  expect(await show("session", damaged)).toContain("Lines are missing from the log of this session: 1, 4 to 5, 7.")
})

test("a subscription that answers late does not hold the page up, and its answer is kept", async () => {
  const windows = [{ providerID: "plan", window: "rolling", used: 0.1 }]
  const { data } = await start(
    { observability: { enabled: true } },
    {},
    { preload: "real.ts", env: { LEAN_TEST_ALLOWANCES: JSON.stringify(windows), LEAN_TEST_ALLOWANCES_MS: "6000" } },
  )
  expect((await data("overview")).allowances).toEqual([])
  expect(await data("allowance")).toEqual(windows)
  expect((await data("overview")).allowances).toEqual(windows)
})

test("without a subscription, a gap or an ended fact the views say so", async () => {
  const { data } = await start(
    { log: { enabled: true }, observability: { enabled: true } },
    { sessions: [session("ses_a")], facts: [FACT] },
  )
  const overview = await data("overview")
  expect([overview.allowances, overview.gaps]).toEqual([[], []])
  // The list does not count a turn that ended in an error; the steps show it.
  const lines = { ses_a: [line("s1", "ses_a", { kind: "stop", name: "turn", reason: "error", status: "failed" })] }
  const show = async (tab: string) => words(await draw({ tab, overview, lines, selected: "ses_a" }))
  expect(await show("cost")).toContain("No window of a subscription is known.")
  const shown = await show("session")
  expect(shown).toContain("No lines are missing from the log of this session.")
  expect(shown).toContain("1 failed, 0 timed out, 0 refused")
  expect(await show("memory")).toContain("1 in force, none ended, 0 proposals rejected")
})

test("every data address refuses without sign-in, through another address and under a foreign name", async () => {
  const { tool, rpc, signedIn, get } = await start(
    { log: { enabled: true }, observability: { enabled: true } },
    { sessions: [session("ses_secret")] },
  )
  const routes = [
    ["GET", "projects"],
    ["GET", "overview"],
    ["GET", "lines?session=ses_secret"],
    ["GET", "allowance"],
    ["GET", "live"],
    ["POST", "look"],
  ] as const
  const call = (method: string, route: string, headers: Record<string, string>) =>
    fetch(new URL(`/api/observability/${route}`, tool.url), {
      method,
      headers,
      ...(method === "POST" ? { body: JSON.stringify({ path: ["theme"], value: "light" }) } : {}),
    })
  for (const [method, route] of routes) {
    for (const headers of [{}, { authorization: `Basic ${btoa("vaxon:wrong")}` }] as Record<string, string>[]) {
      const refused = await call(method, route, headers)
      expect([route, refused.status, await refused.text()]).toEqual([route, 401, ""])
    }
    for (const [name, value] of [
      ["host", "page.example.invalid"],
      ["x-forwarded-for", "192.0.2.7"],
      ["forwarded", "for=192.0.2.7"],
      ["origin", "http://evil.invalid"],
    ] as const) {
      const refused = await call(method, route, { ...signedIn, [name]: value })
      expect([route, name, refused.status, await refused.text()]).toEqual([route, name, 403, ""])
    }
    // Without this the refusals above could come from an address that does not exist.
    const answer = method === "GET" ? await call(method, route, signedIn) : undefined
    if (answer) expect([route, answer.status]).toEqual([route, 200])
    await answer?.body?.cancel()
  }
  expect((await rpc("settings", {})).settings.observability.theme).toBe("dark")
  expect((await call("GET", "look", signedIn)).status).toBe(405)
  expect((await call("POST", "overview", signedIn)).status).toBe(405)
  expect((await get("/api/observability/overview?project=/elsewhere", signedIn)).status).toBe(404)
  expect((await get("/api/observability/nothing", signedIn)).status).toBe(404)
})

test("the code of the link signs the page in once, and the page keeps no key and loads nothing from elsewhere", async () => {
  const { tool, get } = await start({ observability: { enabled: true } })
  const pair = await tool.api("POST", "/api/pair")
  const connect = () => get(`/auth/connect/${pair.code}`, { accept: "application/json" })
  const { token } = await (await connect()).json()
  const read = () => get("/api/observability/projects", { authorization: `Basic ${btoa(`vaxon:${token}`)}` })
  // Signing in opens the settings folder a moment later; it must not turn up as a project.
  for (const wait of [0, 1500]) {
    await Bun.sleep(wait)
    expect(await (await read()).json()).toEqual([{ directory: tool.project, name: path.basename(tool.project) }])
  }
  expect((await connect()).status).toBe(401)

  const shell = await get("/observability")
  const html = await shell.text()
  expect(html.length).toBeGreaterThan(50_000)
  const tags = html.replace(/(<(script|style)\b[^>]*>)[\s\S]*?<\/\2>/g, "$1")
  expect(tags).toMatch(/<script\b/)
  expect(tags).not.toMatch(/<[^>]+\s(?:src|href)=/)
  expect(html).not.toMatch(/@import|url\(\s*["']?https?:/)

  const sources = await Promise.all(
    [...new Bun.Glob("app/**/*.{ts,tsx}").scanSync(page)].map((file) => Bun.file(path.join(page, file)).text()),
  )
  expect(sources.length).toBeGreaterThan(10)
  expect(sources.join("\n")).not.toMatch(
    /dangerouslySetInnerHTML|innerHTML|localStorage|sessionStorage|document\.cookie|indexedDB|\beval\(/,
  )
})

test("the address that the command opens signs the page in, and does so once", async () => {
  const { tool, signedIn } = await start({ observability: { enabled: true } })
  const opened: string[] = []
  const shown: unknown[] = []
  const show = (value: unknown) => void shown.push(value)
  const client = Vaxon.make({ baseUrl: tool.url, headers: signedIn })
  const tui = { context: { client, ui: { toast: { show }, dialog: { alert: show } } } } as unknown as Tui
  await LeanPageLink.open(tui, async (url) => opened.push(url))
  expect(shown).toMatchObject([{ variant: "success" }])
  expect(opened).toHaveLength(1)
  expect(new URL(opened[0]!).pathname).toBe("/observability")
  expect(opened[0]).toMatch(/#pair=[\w-]+$/)

  const enter = async () => JSON.parse(await script("sign-in.mjs", [opened[0]!]))
  const plain = new URL("/observability", opened[0]).href
  expect(await enter()).toEqual({
    signedIn: true,
    projects: [{ directory: tool.project, name: path.basename(tool.project) }],
    shown: plain,
  })
  expect(await enter()).toEqual({ signedIn: false, projects: 401, shown: plain })
})

test.skipIf(process.platform === "win32")(
  "the program that opens the browser never gets the code, only a file that its owner alone can read",
  async () => {
    const { LeanCommands } = await import("../src/commands")
    const child = Object.assign(new EventEmitter(), { unref: () => undefined })
    const started: string[][] = []
    const spawn = spyOn(childProcess, "spawn").mockImplementation(((program: string, args: string[]) => {
      started.push([program, ...args])
      setTimeout(() => child.emit("spawn"), 0)
      return child
    }) as never)
    open.push(async () => spawn.mockRestore())
    const shown: unknown[] = []
    const show = (value: unknown) => void shown.push(value)
    const code = "made-up_code"
    const client = {
      server: {
        info: async () => ({ hostname: os.hostname(), urls: ["http://127.0.0.1:4096"] }),
        pair: async () => ({ code }),
      },
    }
    const tui = {
      context: { client, ui: { toast: { show }, dialog: { alert: show } } },
      settings: () => ({ ...DEFAULTS, observability: { ...DEFAULTS.observability, enabled: true } }),
    } as unknown as Tui
    LeanCommands.register(tui)
      .commands()
      .find((command) => command.id === "lean.observability")!.run!({} as never)
    await until(() => shown.length, Boolean)
    expect(shown).toMatchObject([{ variant: "success", duration: 10_000 }])
    // A browser that cannot read the file leaves the user with this address.
    expect(JSON.stringify(shown)).toContain("open http://127.0.0.1:4096/observability and sign in there")
    expect(JSON.stringify(shown)).not.toContain(code)
    expect(started).toHaveLength(1)
    expect(started.flat().join(" ")).not.toContain(code)

    const file = started[0]!.at(-1)!
    open.push(() => rm(path.dirname(file), { recursive: true, force: true }))
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700)
    const link = `http://127.0.0.1:4096/observability#pair=${code}`
    expect(await readFile(file, "utf8")).toContain(`<meta http-equiv="refresh" content="0;url=${link}">`)

    // The file goes when the browser has had time to read it, and at once when no browser came.
    await LeanPageLink.browse(link, { keepMs: 200 })
    const next = started[1]!.at(-1)!
    expect(existsSync(next)).toBe(true)
    expect(
      await until(
        () => existsSync(path.dirname(next)),
        (there) => !there,
      ),
    ).toBe(false)
    spawn.mockImplementation(((_: string, args: string[]) => {
      started.push(args)
      throw new Error("no browser")
    }) as never)
    expect(
      await LeanPageLink.browse(link).then(
        () => "open",
        () => "failed",
      ),
    ).toBe("failed")
    expect(existsSync(path.dirname(started[2]!.at(-1)!))).toBe(false)
  },
)

test("on Windows the browser gets the link itself, elsewhere only a file", async () => {
  const link = "http://127.0.0.1:4096/observability#pair=made-up_code"
  const opened: [string, string][] = []
  const opener = {
    url: async (value: string) => opened.push(["url", value]),
    file: async (value: string) => opened.push(["file", value]),
  }
  const folders = async () => (await readdir(os.tmpdir())).filter((name) => name.startsWith("vaxon-open-")).toSorted()
  const before = await folders()
  await LeanPageLink.browse(link, { platform: "win32", opener })
  expect(opened).toEqual([["url", link]])
  expect(await folders()).toEqual(before)

  for (const platform of ["linux", "darwin"] as const) {
    opened.length = 0
    await LeanPageLink.browse(link, { platform, opener })
    expect(opened.map(([way]) => way)).toEqual(["file"])
    const file = opened[0]![1]
    open.push(() => rm(path.dirname(file), { recursive: true, force: true }))
    expect(file).toContain("vaxon-open-")
    expect(file).not.toContain("made-up_code")
    // Windows itself keeps no such mode.
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600)
  }
})

test("the page that is sent was built from the sources that are here", async () => {
  const { source } = await import("../page/shell.json")
  const { fingerprint } = await import("../page/fingerprint")
  expect(source).toBe(await fingerprint())
})

test("counted and estimated savings stand apart and are never added up", async () => {
  const feature = (id: string, basis: string, before: number, after: number) =>
    line(id, "ses_a", { kind: "feature", name: "saving", feature: "output", before, after, basis })
  const lines = [
    feature("f1", "counted", 5000, 1000),
    feature("f2", "counted", 300, 100),
    feature("f3", "estimated", 90_000, 20_000),
  ]
  const { data } = await start(
    { log: { enabled: true }, observability: { enabled: true } },
    { sessions: [session("ses_a")], lines },
  )
  const overview = await data("overview")
  const read = await data("lines?session=ses_a")
  const html = await draw({ tab: "cost", overview, lines: { ses_a: read.lines } })
  const text = html.replace(/<[^>]+>/g, " ").replaceAll(",", "")
  const [, counted, estimated] = text.match(/Counted from the log([\s\S]*?)Estimated([\s\S]*?)$/)!
  expect(counted).toContain("4200")
  expect(estimated).toContain("70k")
  // 4,200 and 70,000 together, in the ways the page writes a number.
  for (const sum of ["74200", "74k", "95k", "21k"]) expect(text).not.toContain(sum)
})

test("decisions, problems, memory, money and refused settings of the project are shown", async () => {
  const lines = [
    line("d1", "ses_a", {
      kind: "decision",
      name: "route",
      point: "route",
      question: "Which model passes?",
      questionSet: "v1",
      inputHash: "ab12",
      options: [
        { value: "test/cheap", weight: 0.62 },
        { value: "test/strong", weight: 0.9 },
      ],
      attempts: [{ model: "test/test-decision", ms: 400, result: "ok" }],
      answeredBy: "test/test-decision",
      source: "decision",
      rule: "lowest cost",
      chosen: "test/cheap",
      outcome: { verdict: "wrong", why: "Checks failed twice" },
    }),
    line("t1", "ses_a", {
      kind: "tool",
      name: "shell",
      input: "npm test",
      output: "no output",
      status: "timeout",
      seq: 2,
    }),
  ]
  const { data: read, tool } = await start(
    { log: { enabled: true }, observability: { enabled: true } },
    {
      sessions: [session("ses_a", { timeouts: 1 }), session("ses_b", { costUsd: 0.5 })],
      lines,
      facts: [FACT, { ...FACT, id: "m0", text: "Old lesson.", endedAt: 1_700_000_000_001 }],
    },
  )
  await Bun.write(path.join(tool.project, "vaxon.jsonc"), '{ "lean": { "budget": { "per_task": 5 } } }')
  const overview = await until(
    () => read("overview"),
    (value) => value.problems.length > 0,
  )
  expect(overview.problems.join()).toContain("lean.budget.per_task")
  // With the limits off nobody else counts the money, so the sessions do.
  expect(overview.spentUsd).toBe(0.75)
  expect(overview.memory).toMatchObject({
    facts: 2,
    intact: true,
    list: [{ id: "m1" }, { id: "m0", endedAt: 1_700_000_000_001 }],
  })
  const all = { overview, lines: { ses_a: (await read("lines?session=ses_a")).lines, ses_b: [] } }
  for (const [tab, texts] of [
    ["sessions", ["Title of ses_a", "Title of ses_b"]],
    ["decisions", ["Which model passes?", "Checks failed twice"]],
    ["cost", ["$0.75", "$3.00"]],
    ["problems", ["npm test", "Timed out"]],
    ["memory", ["Run the seed script first."]],
    ["config", ["lean.budget.per_task"]],
  ] as const) {
    const html = await draw({ ...all, tab })
    for (const text of texts) expect(html).toContain(text)
  }
})

test("a setting that comes from a variable is shown as that variable, never as its value", async () => {
  const { data } = await start(
    {
      observability: { enabled: true },
      checks: { quick: ["check --key {env:LEAN_TEST_HIDDEN}"] },
      router: { deny: ["{env:LEAN_TEST_HIDDEN}"] },
    },
    {},
    { env: { LEAN_TEST_HIDDEN: "hidden-value-of-a-key" } },
  )
  const overview = await data("overview")
  expect(overview.settings.checks.quick).toEqual(["check --key {env:LEAN_TEST_HIDDEN}"])
  expect(JSON.stringify(overview)).not.toContain("hidden-value")
})

test("the page changes its own look and nothing else, and open pages hear of it", async () => {
  const { tool, rpc, signedIn } = await start({ observability: { enabled: true } })
  const live = await follow(tool.url, signedIn)
  await until(
    () => live.messages.length,
    (count) => count > 0,
  )
  const post = async (body: unknown) => {
    const response = await fetch(new URL("/api/observability/look", tool.url), {
      method: "POST",
      headers: signedIn,
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
    return [response.status, response.status === 200 ? (await response.json()).problems : undefined]
  }
  expect(await post({ path: ["theme"], value: "light" })).toEqual([200, []])
  expect(await post({ path: ["live", "newest"], value: "bottom" })).toEqual([200, []])
  const refused = await post({ path: ["accent"], value: "red" })
  expect(refused[1].join()).toContain("lean.observability.accent")
  for (const body of [
    { path: ["enabled"], value: false },
    { path: ["..", "keys", "enabled"], value: false },
    { path: ["__proto__", "x"], value: 1 },
    { path: ["constructor"], value: 1 },
    { path: [], value: {} },
    { path: ["theme"] },
    { path: "theme", value: "dark" },
    "null",
    "{",
  ])
    expect([body, (await post(body))[0]]).toEqual([body, 400])
  const { settings } = await rpc("settings", {})
  expect(settings.observability).toMatchObject({
    enabled: true,
    theme: "light",
    accent: "#0a84ff",
    live: { newest: "bottom" },
  })
  await until(
    () => live.messages.filter((message) => message.type === "settings").length,
    (count) => count > 0,
  )
  expect(live.messages).toContainEqual({ type: "settings" })

  await rpc("set", { target: "user", path: ["observability", "enabled"], value: false })
  await until(
    () => live.ended,
    (ended) => ended,
  )
  expect(live.ended).toBe(true)
})

test("an open page gets the lines of a log that is switched on later", async () => {
  const { provider, tool, rpc, signedIn } = await start({ observability: { enabled: true } })
  const live = await follow(tool.url, signedIn)
  const ready = () => live.messages.filter((message) => message.type === "ready").length
  await until(ready, (count) => count === 1)
  await rpc("set", { target: "user", path: ["log", "enabled"], value: true })
  expect(await until(ready, (count) => count === 2)).toBe(2)
  provider.script([{ text: "done" }])
  const id = await tool.createSession({ title: "Later" })
  await tool.prompt(id, "hello")
  const lines = () => live.messages.filter((message) => message.type === "line")
  await until(lines, (items) => items.length > 2)
  expect(lines()[0].line).toMatchObject({ session: id, kind: "user", text: "hello" })
})

test("a project and its subfolder that are both open share the page, and it shows the lines of both", async () => {
  const { provider, tool, data, signedIn } = await start(
    { log: { enabled: true }, observability: { enabled: true } },
    {},
    {
      preload: "real.ts",
      // An empty repository, which makes the subfolder a part of the same project.
      files: {
        ".git/HEAD": "ref: refs/heads/main\n",
        ".git/objects/keep": "",
        ".git/refs/keep": "",
        "below/note.txt": "",
      },
    },
  )
  const below = path.join(tool.project, "below")
  provider.script(Array.from({ length: 8 }, () => ({ text: "done" })))
  // One page that was there before the subfolder opened, and one that comes after it.
  const early = await follow(tool.url, signedIn)
  await until(() => early.messages.length, Boolean)
  const upper = await tool.createSession({ title: "Above" })
  await tool.prompt(upper, "hello")
  const lower = await tool.createSession({ title: "Below", location: { directory: below } })
  await tool.prompt(lower, "hello")
  expect((await data("projects")).map((item: any) => item.directory)).toEqual([tool.project])
  const late = await follow(tool.url, signedIn)
  await until(() => late.messages.length, Boolean)
  // An open page takes up a folder at the next look for one.
  await Bun.sleep(1000)
  for (const id of [upper, lower]) await tool.prompt(id, "again")
  const seen = () =>
    [early, late].map(({ messages }) =>
      [upper, lower].map((id) =>
        messages.some(
          (message) => message.line?.session === id && message.line.kind === "stop" && message.line.seq > 5,
        ),
      ),
    )
  expect(await until(seen, (all) => all.flat().every(Boolean))).toEqual([
    [true, true],
    [true, true],
  ])
  for (const id of [upper, lower]) {
    const { lines } = await data(`lines?session=${id}`)
    expect(lines.filter((item: any) => item.kind === "stop")).toHaveLength(2)
  }
})

test("the page stays while one folder of a project is open and goes with the last one", async () => {
  const { LeanPages } = await import("../src/pages")
  const { Effect, Exit, Scope } = await import("effect")
  const folder = async (lean: string) => {
    const scope = Effect.runSync(Scope.make())
    await Effect.runPromise(LeanPages.add("/shared", lean as never).pipe(Scope.provide(scope)))
    return () => Effect.runPromise(Scope.close(scope, Exit.void))
  }
  const [upper, lower] = [await folder("upper"), await folder("lower")]
  await lower()
  expect(LeanPages.projects().has("/shared")).toBe(true)
  await upper()
  expect(LeanPages.projects().has("/shared")).toBe(false)
})

test("an action that ran when the tool was killed is shown and logged as ended", async () => {
  const settings = { log: { enabled: true }, observability: { enabled: true } }
  const { provider, tool, data } = await start(settings, {}, { preload: "real.ts" })
  provider.script([{ text: "done" }])
  const id = await tool.createSession({ title: "Cut off" })
  await tool.prompt(id, "hello")
  const { sessions } = await until(
    () => data("overview"),
    (overview) => overview.sessions.length > 0,
  )
  await tool.end()

  // What a loss of power leaves: starts without ends, from days ago.
  const file = path.join(tool.project, ".lean", sessions[0].file)
  const rows = async () =>
    (await readFile(file, "utf8"))
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row))
  const seq = (await rows()).length
  const at = Date.now() - 3 * 86_400_000
  const old = [
    line("t-cut", id, { kind: "tool", name: "shell", input: "sleep 9", at }),
    line("p-cut", id, { kind: "approval", name: "shell", action: "shell", resource: "x", at: at + 4000 }),
  ].map((item, index) => ({ ...(item as object), took: undefined, status: "running", seq: seq + 1 + index }))
  await appendFile(file, old.map((item) => `${JSON.stringify(item)}\n`).join(""))

  const again = await TestTool.start({
    home: tool.home,
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: provider.settings(["test-model"], ["test-decision"]) },
      lean: settings,
    },
  })
  open.push(again.stop)
  const at2 = `location%5Bdirectory%5D=${encodeURIComponent(again.project)}`
  const read = async () => {
    await again.api("GET", `/api/location?${at2}`)
    const answer = await again.api("GET", `/api/observability/lines?session=${id}`).catch(() => undefined)
    return (answer?.lines ?? []) as Line[]
  }
  const shown = await until(read, (items) => items.length > 0)
  const cut = (items: readonly Line[]) =>
    ["t-cut", "p-cut"].map((name) => {
      const found = items.findLast((item) => item.id === name)!
      return [found.status, found.at] satisfies [Line["status"], number]
    })
  const ended: [Line["status"], number][] = [
    ["failed", at],
    ["refused", at + 4000],
  ]
  expect(cut(shown)).toEqual(ended)
  expect(shown.find((item) => item.id === "t-cut")!.took).toBeLessThan(Date.now() - at)
  expect(events(shown, Date.now()).some((event) => event.status === "running")).toBe(false)

  // The log itself ends them when the session is used again.
  provider.script([{ text: "done" }])
  await again.prompt(id, "go on")
  expect(
    cut(await until(rows, (items) => items.some((item) => item.id === "t-cut" && item.status !== "running"))),
  ).toEqual(ended)
})

test("the cost of a session is on the days its calls were made", async () => {
  const noon = new Date(2026, 0, 31, 12).getTime()
  const call = (id: string, days: number, costUsd: number, listUsd: number) =>
    line(id, "ses_a", {
      kind: "model",
      name: "m",
      model: "test/a",
      purpose: "work",
      at: noon + days * 86_400_000,
      costUsd,
      listUsd,
    })
  const overview = {
    ...(await start({ observability: { enabled: true } }).then(({ data }) => data("overview"))),
    sessions: [session("ses_a", { startedAt: noon, costUsd: 4, listUsd: 7 }), session("ses_b", { startedAt: noon })],
  }
  const lines = { ses_a: [call("c3", 5, 3, 3), call("c1", 0, 1, 2), call("c2", 0, 0, 2)] }
  const html = await draw({ tab: "cost", overview, lines })
  const chart = html.slice(html.indexOf("Cost per day"))
  const table = chart.slice(chart.indexOf("<table"), chart.indexOf("</table>"))
  const cells = [...table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((row) => words(row[1]!).trim())
  expect(cells.slice(1)).toEqual([`${fmtDate(noon)} $1.00 $3.00`, `${fmtDate(noon + 5 * 86_400_000)} $3.00 $0`])
})

test("with the switch off nothing is registered: both addresses answer as without the page", async () => {
  const { tool, get, signedIn } = await start({ log: { enabled: true } })
  const shell = await get("/observability")
  const other = await get("/any-other-page")
  expect([shell.status, await shell.text()]).toEqual([other.status, await other.text()])
  for (const route of ["projects", "overview", "live"]) {
    const answer = await get(`/api/observability/${route}`, signedIn)
    const unknown = await get("/api/no-such-address", signedIn)
    expect([answer.status, await answer.text()]).toEqual([unknown.status, await unknown.text()])
  }
  expect(tool.output()).not.toContain("a feature could not start")

  const { LeanRuntime } = await import("../src/runtime")
  const { LeanPages } = await import("../src/pages")
  const { LeanFeatures } = await import("../src/features")
  const { Effect } = await import("effect")
  const entry = LeanFeatures.ALL.find((feature) => feature.switch === "observability")!
  const seen: string[] = []
  const run = (enabled: boolean) =>
    Effect.gen(function* () {
      const runtime = yield* LeanRuntime.make({
        folders: { project: "/project", lean: "/project/.lean", data: "/data" },
        sources: Effect.succeed([{ scope: "user", value: { observability: { enabled } } }]),
        write: () => Effect.void,
        features: [
          {
            ...entry,
            stage: "first",
            register: (lean) => Effect.suspend(() => (seen.push("on"), entry.register(lean))),
          },
        ],
      })
      yield* runtime.run("first", {} as never, {} as never)
      return LeanPages.projects().size
    }).pipe(Effect.scoped, Effect.runPromise)
  expect([await run(false), seen]).toEqual([0, []])
  expect([await run(true), seen]).toEqual([1, ["on"]])
  expect(LeanPages.projects().size).toBe(0)
})

/** A session of 33 tokens, its subagent of 5,021 with a failed call, a subagent of that one, and a later memory run. */
function family(): Seed {
  const began = 1_700_000_000_000
  const of = (id: string, agent: string, after: number, tokens: number, parent?: string, more: object = {}) => [
    line(`start:${id}`, id, {
      kind: "system",
      event: "start",
      name: `Title of ${id}`,
      agent,
      at: began + after,
      ...(parent ? { detail: parent } : {}),
    }),
    line(`model:${id}`, id, {
      kind: "model",
      name: `call of ${id}`,
      agent,
      at: began + after + 1,
      purpose: "work",
      model: "test/test-model",
      tokens: { input: tokens, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      costUsd: tokens / 1000,
      ...more,
    }),
  ]
  return {
    lines: [
      ...of("ses_main", "build", 0, 33),
      ...of("ses_child", "explore", 100, 5021, "ses_main", { status: "failed" }),
      ...of("ses_deep", "general", 200, 100, "ses_child"),
      ...of("ses_memory", "memory", 300, 999),
    ],
  }
}

/** The words of one tab drawn from what the server says, with the lines of every session read. */
async function familyPage(tab: "live" | "session", selected?: string) {
  const { data } = await start({ log: { enabled: true }, observability: { enabled: true } }, family())
  const overview = await data("overview")
  const ids: string[] = overview.sessions.map((item: any) => item.id)
  const lines = Object.fromEntries(
    await Promise.all(ids.map(async (id) => [id, (await data(`lines?session=${id}`)).lines])),
  )
  return words(await draw({ tab, overview, lines, selected }))
}

test("the live page stays with the session that started subagents and the memory agent, and shows their work", async () => {
  const text = await familyPage("live")
  expect(text).toContain("Title of ses_main")
  for (const id of ["ses_main", "ses_child", "ses_deep"]) expect(text).toContain(`call of ${id}`)
  expect(text).not.toContain("call of ses_memory")
  for (const agent of ["build", "explore", "general"]) expect(text).toContain(agent)
  // 33 + 5,021 + 100 tokens and their money, and the failed call of the subagent.
  expect(text).toContain("5,154")
  expect(text).toContain("$5.15")
  expect(text).toContain("1 failed, 0 timed out, 0 refused")
  // The memory run is not offered to be followed, the subagent is.
  expect(text).not.toContain("Title of ses_memory")
})

test("the view of a session counts its subagents, and that of a subagent only itself", async () => {
  const main = await familyPage("session", "ses_main")
  expect(main).toContain("call of ses_deep")
  expect(main).toContain("5,154")
  expect(main).toContain("$5.15")

  const child = await familyPage("session", "ses_child")
  expect(child).toContain("call of ses_child")
  expect(child).not.toContain("call of ses_deep")
  expect(child).not.toContain("call of ses_main")
  expect(child).toContain("5,021")
}, 60_000)
