import { afterEach, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { FakeProvider, textOf, type Answer } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

/** Fails while state.txt holds "bad". What ran is noted outside the project, so that a check changes nothing. */
const CHECK = `
const fs = require("node:fs")
const [name] = process.argv.slice(2)
const state = fs.existsSync("state.txt") ? fs.readFileSync("state.txt", "utf8") : ""
if (name === "wait") fs.writeFileSync("../wait.pid", String(process.pid))
fs.appendFileSync("../runs.txt", name + " " + (process.env.LEAN_TEST_SECRET ?? "no-secret") + "\\n")
if (name === "format" && state.includes("messy")) fs.writeFileSync("state.txt", state.replace("messy", "tidy"))
if (name === "wait") setInterval(() => {}, 1000)
if (state.includes("bad")) {
  console.log("expected a good state, got: " + state)
  process.exit(1)
}
`
const check = (name: string) => `"${process.execPath}" check.js ${name}`
const shell = (command: string) => (process.platform === "win32" ? `& ${command}` : command)
const write = (file: string, content: string) => ({ tools: [{ name: "write", input: { path: file, content } }] })

async function start(
  checks: Record<string, unknown> | undefined,
  options: {
    files?: Record<string, string>
    lean?: Record<string, unknown>
    permissions?: ReadonlyArray<{ action: string; resource: string; effect: string }>
    env?: Record<string, string>
    /** The log that writes files, in place of the one that notes its lines. */
    realLog?: boolean
    /** A tool that ended, to start again with what it kept. */
    from?: { tool: TestTool.Tool; session: string }
  } = {},
) {
  const provider = FakeProvider.start()
  open.push(provider.stop)
  const log = path.join(os.tmpdir(), `vaxon-checks-${crypto.randomUUID()}.jsonl`)
  open.push(async () => void (await Bun.file(log).delete().catch(() => {})))
  const preload = path.join(os.tmpdir(), `vaxon-checks-${crypto.randomUUID()}.mjs`)
  open.push(async () => void (await Bun.file(preload).delete().catch(() => {})))
  await Bun.write(
    preload,
    `import { writeFileSync } from "node:fs"\nwriteFileSync(process.env.LEAN_TEST_PID, String(process.pid))\n` +
      (options.realLog ? "" : `import ${JSON.stringify(path.join(import.meta.dir, "fixture/checks/stand-ins.ts"))}\n`),
  )
  const pid = `${preload}.pid`
  open.push(async () => void (await Bun.file(pid).delete().catch(() => {})))
  const tool = await TestTool.start({
    preload,
    home: options.from?.tool.home,
    env: { LEAN_TEST_LOG: log, LEAN_TEST_PID: pid, LEAN_TEST_SECRET: "made-up-secret", ...options.env },
    files: options.from ? {} : { "check.js": CHECK, "state.txt": "good", ...options.files },
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }, ...(options.permissions ?? [])],
      providers: { test: provider.settings(["test-model"]) },
      lean: { log: { enabled: true }, ...options.lean, ...(checks ? { checks } : {}) },
    },
  })
  open.push(tool.stop)
  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  const rpc = async (method: string, input: unknown) =>
    (await tool.api("POST", `/api/rpc/vaxon.lean/${method}?${at}`, { input })).output
  // The features answer as soon as the project is loaded, which the first request starts.
  await until(async () => rpc("settings", {}).catch(() => undefined))
  const session = options.from?.session ?? (await tool.createSession({ title: "Checks" }))
  const receipt = async () => (await rpc("status", { sessionID: session })).receipt
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [])
  const runs = () => read(path.join(tool.home, "runs.txt")).map((line) => line.split(" ")[0])
  const lines = () => read(log).map((line) => JSON.parse(line))
  /** The tool ends as in a power cut: it gets no chance to finish anything. */
  const kill = async () => {
    process.kill(Number(readFileSync(pid, "utf8")), "SIGKILL")
    await until(() => fetch(tool.url).then(() => false, () => true))
    // On Windows a check outlives a killed tool and would hold the folder of the test for ever.
    const waiting = path.join(tool.home, "wait.pid")
    if (!existsSync(waiting)) return
    try {
      process.kill(Number(readFileSync(waiting, "utf8")), "SIGKILL")
    } catch {}
  }
  const sent = () => provider.requests.filter((request) => request.kind === "work")
  return { provider, tool, session, receipt, runs, lines, sent, rpc, kill }
}

/** Sets a goal and waits until the session is idle. Returns the receipts there were each time the goal was judged. */
async function pursue(
  { provider, tool, session, lines }: Awaited<ReturnType<typeof start>>,
  work: Answer[],
  verdicts: ("continue" | "done")[],
) {
  const judged: string[][] = []
  provider.script((request) => {
    if (request.kind !== "work") return { text: "Test title" }
    if (!textOf(request.body.messages?.at(-1)?.content).startsWith("You are now the reviewer for the session's goal"))
      return work.shift() ?? { text: "done" }
    const receipts = lines().filter((line) => line.event === "receipt")
    const verdict = verdicts[judged.push(receipts.map((line) => line.receipt.verdict)) - 1] ?? "done"
    return { text: JSON.stringify({ verdict, reason: `verdict ${judged.length}` }) }
  })
  await tool.api("POST", `/api/session/${session}/command`, { name: "goal", text: "make the state good" })
  await tool.api("POST", `/api/experimental/session/${session}/wait`)
  return judged
}

/** Waits for a state; the time limit of the test ends a wait that never does. */
async function until<A>(read: () => Promise<A>) {
  while (true) {
    const value = await read()
    if (value) return value
    await Bun.sleep(50)
  }
}

test("with the checks off nothing is registered, no command runs, there is no receipt and no message is added", async () => {
  const { provider, tool, session, receipt, runs, lines, sent } = await start({
    mode: "off",
    quick: [check("quick")],
    full: [check("full")],
  })
  provider.script([write("state.txt", "bad"), { text: "done" }])
  await tool.prompt(session, "change it")
  expect(lines().filter((line) => line.registered)).toEqual([])
  expect(await receipt()).toBeNull()
  expect(runs()).toEqual([])
  expect(sent()).toHaveLength(2)
  expect(lines().filter((line) => line.kind === "check")).toEqual([])
})

test("a turn that changed files ends PROVEN when quick and full checks pass, and a turn without changes runs none", async () => {
  const { provider, tool, session, receipt, runs, lines } = await start({
    mode: "report",
    quick: [check("quick")],
    full: [check("full")],
  })
  provider.script([{ text: "nothing to do" }, write("state.txt", "better"), { text: "done" }])
  expect(lines().filter((line) => line.registered)).toEqual([{ registered: "checks" }])
  await tool.prompt(session, "look")
  expect(await receipt()).toBeNull()
  expect(runs()).toEqual([])
  await tool.prompt(session, "change it")
  expect(await receipt()).toEqual({
    verdict: "PROVEN",
    checks: [
      { command: check("quick"), level: "quick", state: "passed", exit: 0 },
      { command: check("full"), level: "full", state: "passed", exit: 0 },
    ],
    weakened: [],
  })
  expect(runs()).toEqual(["quick", "full"])
  const written = lines().filter((line) => line.kind === "check")
  expect(written.map((line) => [line.level, line.status])).toEqual([
    ["quick", "running"],
    ["quick", "ok"],
    ["full", "running"],
    ["full", "ok"],
  ])
  expect(written[1].id).toBe(written[0].id)
  expect(lines().filter((line) => line.event === "receipt").map((line) => line.receipt.verdict)).toEqual(["PROVEN"])
})

test("a failed check goes back to the model, and after the fix the turn is PROVEN", async () => {
  const { provider, tool, session, receipt, runs, sent, lines } = await start({
    mode: "return",
    full: [check("full")],
  })
  provider.script([write("state.txt", "bad"), { text: "done" }, write("state.txt", "good again"), { text: "fixed" }])
  await tool.prompt(session, "change it")
  expect((await receipt()).verdict).toBe("PROVEN")
  expect(runs()).toEqual(["full", "full"])
  expect(sent()).toHaveLength(4)
  const back = JSON.stringify(sent()[2]!.body.messages)
  expect(back).toContain("return 1 of 2")
  expect(back).toContain("expected a good state, got: bad")
  // One receipt ends the turn, and the first failure stays with the same model.
  expect(lines().filter((line) => line.event === "receipt")).toHaveLength(1)
  expect(lines().filter((line) => line.escalate)).toEqual([])
})

test("a failure goes back twice, the second time to the strong model, and then the turn stops UNPROVEN", async () => {
  const { provider, tool, session, receipt, runs, sent, lines } = await start(
    { mode: "return", quick: [check("quick")], full: [check("full")] },
    { lean: { router: { mode: "fixed" } } },
  )
  // The command line changes the file, not an edit tool.
  const change = shell(`"${process.execPath}" -e "require('node:fs').writeFileSync('state.txt','bad')"`)
  provider.script([{ tools: [{ name: "shell", input: { command: change } }] }, { text: "done" }])
  await tool.prompt(session, "change it")
  expect(await receipt()).toMatchObject({
    verdict: "UNPROVEN",
    checks: [
      { level: "quick", state: "failed", exit: 1 },
      { level: "full", state: "not_run", why: "a quick check did not pass" },
    ],
  })
  expect(runs()).toEqual(["quick", "quick", "quick"])
  expect(sent()).toHaveLength(4)
  expect(lines().filter((line) => line.escalate)).toHaveLength(1)
})

test("quick checks without full ones are CHECKED, and a removed test is named on the receipt", async () => {
  const { provider, tool, session, receipt } = await start(
    { mode: "report", quick: [check("quick")] },
    { files: { "sum.test.ts": 'test("adds", () => expect(1 + 1).toBe(2))' } },
  )
  const remove = shell(`"${process.execPath}" -e "require('node:fs').rmSync('sum.test.ts')"`)
  provider.script([{ tools: [{ name: "shell", input: { command: remove } }] }, { text: "done" }])
  await tool.prompt(session, "change it")
  expect(await receipt()).toMatchObject({
    verdict: "CHECKED",
    why: "no full checks are configured",
    weakened: ["sum.test.ts (removed)"],
  })
})

test("a check that changes files makes every check run again", async () => {
  const { provider, tool, session, receipt, runs } = await start({
    mode: "report",
    full: [check("full"), check("format")],
  })
  provider.script([write("state.txt", "messy"), { text: "done" }])
  await tool.prompt(session, "change it")
  expect((await receipt()).verdict).toBe("PROVEN")
  expect(runs()).toEqual(["full", "format", "full", "format"])
})

test("a turn that changes its own checks runs those of its start and is not PROVEN", async () => {
  const { provider, tool, session, receipt, runs } = await start({ mode: "report", full: [check("full")] })
  const easier = JSON.stringify({ lean: { checks: { full: ["exit 0"] } } })
  provider.script([write("vaxon.jsonc", easier), { text: "done" }])
  await tool.prompt(session, "change it")
  expect(await receipt()).toMatchObject({
    verdict: "CHECKED",
    checks: [{ command: check("full"), state: "passed" }],
    why: "the turn changed lean.checks, the commands of its start were used",
  })
  expect(runs()).toEqual(["full"])
})

test("a changed limit of lean.checks in the user's settings is not PROVEN either", async () => {
  const { provider, tool, session, receipt, sent, rpc } = await start({ mode: "report", full: [check("full")] })
  provider.script(async (request) => {
    if (request.kind !== "work") return { text: "Test title" }
    if (sent().length === 1) return write("state.txt", "better")
    await rpc("set", { target: "user", path: ["checks", "timeout_minutes"], value: 5 })
    return { text: "done" }
  })
  await tool.prompt(session, "change it")
  expect(await receipt()).toMatchObject({
    verdict: "CHECKED",
    why: "the turn changed lean.checks, the commands of its start were used",
  })
})

test("what a turn changed before a queued message took over is in the receipt of the next one", async () => {
  const { provider, tool, session, receipt, runs, sent } = await start(
    { mode: "report", full: [check("full")] },
    { files: { "sum.test.ts": 'test("adds", () => expect(1 + 1).toBe(2))' } },
  )
  const remove = shell(`"${process.execPath}" -e "require('node:fs').rmSync('sum.test.ts')"`)
  provider.script(async (request) => {
    if (request.kind !== "work") return { text: "Test title" }
    if (sent().length === 1) return { tools: [{ name: "shell", input: { command: remove } }] }
    // The message waits in the queue before the first turn ends, so the session never becomes idle between them.
    if (sent().length === 2)
      await tool.api("POST", `/api/session/${session}/prompt`, { text: "and now look", delivery: "queue" })
    return { text: "done" }
  })
  await tool.prompt(session, "change it")
  expect(sent()).toHaveLength(3)
  expect(runs()).toEqual(["full"])
  expect(await receipt()).toMatchObject({ verdict: "PROVEN", weakened: ["sum.test.ts (removed)"] })
})

test("after an edit only inside a nested repository the earlier PROVEN is not the last receipt", async () => {
  const nested = `process.exit(require("node:fs").readFileSync("nested/state.txt", "utf8") === "good" ? 0 : 1)`
  const { provider, tool, session, receipt } = await start(
    { mode: "report", full: [`"${process.execPath}" nested.js`] },
    { files: { "nested.js": nested, "nested/state.txt": "good" } },
  )
  for (const cwd of [tool.project, path.join(tool.project, "nested")])
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd }).exitCode).toBe(0)
  provider.script([write("state.txt", "better"), { text: "done" }, write("nested/state.txt", "bad"), { text: "done" }])
  await tool.prompt(session, "change it")
  expect((await receipt()).verdict).toBe("PROVEN")
  await tool.prompt(session, "change the nested one")
  expect((await receipt()).verdict).toBe("UNPROVEN")
})

test("a failed turn runs no check and is UNPROVEN", async () => {
  const { provider, tool, session, receipt, runs } = await start({ mode: "return", full: [check("full")] })
  provider.script([write("state.txt", "better"), { status: 400, text: "refused" }])
  await tool.prompt(session, "change it")
  expect(await until(receipt)).toMatchObject({
    verdict: "UNPROVEN",
    checks: [{ state: "not_run", why: "the turn failed" }],
    why: "the turn failed; not run: " + check("full"),
  })
  expect(runs()).toEqual([])
})

test("an interrupt during a check ends the turn UNPROVEN", async () => {
  const { provider, tool, session, receipt, runs, lines } = await start({ mode: "return", full: [check("wait")] })
  provider.script([write("state.txt", "better"), { text: "done" }])
  await tool.api("POST", `/api/session/${session}/prompt`, { text: "change it" })
  await until(async () => runs().length)
  await tool.api("POST", `/api/session/${session}/interrupt`)
  expect(await until(receipt)).toMatchObject({ verdict: "UNPROVEN", why: expect.stringContaining("interrupted") })
  const written = lines().filter((line) => line.kind === "check")
  expect(written.map((line) => line.status)).toEqual(["running", "failed"])
  expect(written[1].id).toBe(written[0].id)
})

test("a check gets the cleaned environment while keys are removed", async () => {
  const { provider, tool, session } = await start(
    { mode: "report", full: [check("full")] },
    { lean: { keys: { enabled: true } } },
  )
  provider.script([write("state.txt", "better"), { text: "done" }])
  await tool.prompt(session, "change it")
  expect(readFileSync(path.join(tool.home, "runs.txt"), "utf8")).toBe("full no-secret\n")
})

test("a check over its time limit is a failure", async () => {
  const { provider, tool, session, receipt } = await start({
    mode: "report",
    full: [check("wait")],
    timeout_minutes: 0.05,
  })
  provider.script([write("state.txt", "better"), { text: "done" }])
  await tool.prompt(session, "change it")
  expect(await receipt()).toMatchObject({ verdict: "UNPROVEN", checks: [{ state: "timeout" }] })
})

test("an active goal is judged after the receipt of the turn, in each round", async () => {
  const started = await start({ mode: "report", full: [check("full")] })
  const judged = await pursue(
    started,
    [write("state.txt", "bad"), { text: "done" }, write("state.txt", "good again"), { text: "fixed" }],
    ["continue", "done"],
  )
  expect(judged).toEqual([["UNPROVEN"], ["UNPROVEN", "PROVEN"]])
  expect(started.runs()).toEqual(["full", "full"])
  expect(started.sent()).toHaveLength(6)
})

test("while a failed check sends the model back, an active goal is not judged before the receipt", async () => {
  const started = await start({ mode: "return", full: [check("full")] })
  const judged = await pursue(
    started,
    [write("state.txt", "bad"), { text: "done" }, write("state.txt", "good again"), { text: "fixed" }],
    ["done"],
  )
  expect(judged).toEqual([["PROVEN"]])
  expect(started.runs()).toEqual(["full", "full"])
  expect(started.sent()).toHaveLength(5)
  // Input of the checks keeps the session working, so it became idle once.
  expect(started.lines().filter((line) => line.ran)).toEqual([{ ran: "experimental.idle" }])
  expect(started.lines().flatMap((line) => line.uses ?? [])).toContain("experimental.idle.before")
})

test("with the checks off nothing uses the hook before idle, and an active goal is judged as in stock", async () => {
  const started = await start({ mode: "off", full: [check("full")] })
  const judged = await pursue(started, [write("state.txt", "bad"), { text: "done" }], ["continue", "done"])
  expect(judged).toEqual([[], []])
  expect(started.lines().filter((line) => line.uses)).toEqual([])
  expect(started.lines().filter((line) => line.ran)).toEqual([
    { ran: "experimental.idle" },
    { ran: "experimental.idle" },
  ])
  expect(started.sent()).toHaveLength(5)
})

test("a session that only answers is not checked for what another session changed meanwhile", async () => {
  const { provider, tool, session, receipt, runs, sent, lines } = await start({ mode: "return", full: [check("full")] })
  provider.script(async (request) => {
    if (request.kind !== "work") return { text: "Test title" }
    if (sent().length === 1) return { tools: [{ name: "read", input: { path: "state.txt" } }] }
    await Bun.write(path.join(tool.project, "state.txt"), "bad")
    return { text: "it is good" }
  })
  await tool.prompt(session, "what is the state?")
  expect(sent()).toHaveLength(2)
  expect(await receipt()).toBeNull()
  expect(runs()).toEqual([])
  expect(lines().filter((line) => line.event === "receipt")).toEqual([])
})

test("a failed turn that changed nothing gets no receipt for the work of another session", async () => {
  const { provider, tool, session, receipt, sent } = await start({ mode: "return", full: [check("full")] })
  provider.script(async (request) => {
    if (request.kind !== "work") return { text: "Test title" }
    if (sent().length > 1) return { text: "done" }
    await Bun.write(path.join(tool.project, "state.txt"), "bad")
    return { status: 400, text: "refused" }
  })
  await tool.prompt(session, "what is the state?")
  // A second turn is there only after the end of the first one was seen.
  await tool.prompt(session, "again")
  expect(await receipt()).toBeNull()
})

test("what a subagent changed is checked with the turn that started it", async () => {
  const { provider, tool, session, receipt, runs } = await start({ mode: "report", full: [check("full")] })
  provider.script([
    { tools: [{ name: "subagent", input: { agent: "general", description: "change", prompt: "change it" } }] },
    write("state.txt", "bad"),
    { text: "changed" },
    { text: "done" },
  ])
  await tool.prompt(session, "let another one change it")
  expect(await Bun.file(path.join(tool.project, "state.txt")).text()).toBe("bad")
  expect((await until(receipt)).verdict).toBe("UNPROVEN")
  expect(runs()).toContain("full")
})

test("a file that Code Mode writes without a tool of its own is a change of the session", async () => {
  const { provider, tool, session, receipt, runs } = await start({ mode: "report", full: [check("full")] })
  provider.script([
    { tools: [{ name: "execute", input: { code: 'await Bun.file("state.txt").write("bad")' } }] },
    { text: "done" },
  ])
  await tool.prompt(session, "change it")
  expect(await Bun.file(path.join(tool.project, "state.txt")).text()).toBe("bad")
  expect((await receipt()).verdict).toBe("UNPROVEN")
  expect(runs()).toEqual(["full"])
})

test("what a command in the background changes after the receipt is checked in the same turn", async () => {
  // Without Code Mode around it, so that it is a shell in the background and the turn does not wait for it.
  const { provider, tool, session, receipt, runs } = await start(
    { mode: "report", full: [check("full")] },
    { env: { VAXON_FLAGS: "-full_codemode" } },
  )
  const late = `setTimeout(() => require('node:fs').writeFileSync('state.txt','bad'), 6000)`
  const command = shell(`"${process.execPath}" -e "${late}"`)
  provider.script([{ tools: [{ name: "shell", input: { command, background: true } }] }, write("state.txt", "better")])
  await tool.prompt(session, "change it")
  expect((await receipt()).verdict).toBe("PROVEN")
  await until(async () => (await receipt()).verdict === "UNPROVEN")
  expect(runs()).toEqual(["full", "full"])
})

test("what a command left in the background changes during a later answer gets a receipt but is not sent back", async () => {
  const { provider, tool, session, receipt, runs, sent } = await start(
    { mode: "return", full: [check("full")] },
    { env: { VAXON_FLAGS: "-full_codemode" } },
  )
  const waits = `setInterval(() => { if (fs.existsSync('../go')) { fs.writeFileSync('state.txt','bad'); process.exit() } }, 50)`
  const command = shell(`"${process.execPath}" -e "const fs = require('node:fs'); ${waits}"`)
  provider.script(async (request) => {
    if (request.kind !== "work") return { text: "Test title" }
    if (sent().length === 1) return { tools: [{ name: "shell", input: { command, background: true } }] }
    if (sent().length === 2) return write("state.txt", "better")
    if (sent().length === 4) {
      await Bun.write(path.join(tool.home, "go"), "")
      await until(async () => (await Bun.file(path.join(tool.project, "state.txt")).text()) === "bad")
    }
    return { text: "done" }
  })
  await tool.prompt(session, "change it")
  expect((await receipt()).verdict).toBe("PROVEN")
  await tool.prompt(session, "how is it?")
  expect((await receipt()).verdict).toBe("UNPROVEN")
  expect(runs()).toEqual(["full", "full"])
  expect(sent().some((request) => JSON.stringify(request.body.messages).includes("return 1 of 2"))).toBe(false)
})

test("after a restart in the middle of a turn its changes are UNPROVEN, not the PROVEN of the turn before", async () => {
  const settings = { mode: "return", full: [check("full")] }
  const first = await start(settings)
  first.provider.script(async (request) => {
    if (request.kind !== "work") return { text: "Test title" }
    if (first.sent().length === 1) return write("state.txt", "better")
    if (first.sent().length === 3) return write("state.txt", "bad")
    return first.sent().length === 4 ? { text: "too late", delayMs: 60_000 } : { text: "done" }
  })
  await first.tool.prompt(first.session, "change it")
  expect((await first.receipt()).verdict).toBe("PROVEN")
  await first.tool.api("POST", `/api/session/${first.session}/prompt`, { text: "change it again" })
  await until(async () => first.sent().length === 4)
  await first.kill()

  const second = await start(settings, { from: first })
  await second.tool.prompt(second.session, "go on")
  expect(await second.receipt()).toMatchObject({
    verdict: "UNPROVEN",
    checks: [{ command: check("full"), state: "not_run", why: "the tool was restarted" }],
    why: expect.stringContaining("the tool was restarted"),
  })
  const receipts = () => second.lines().filter((line) => line.event === "receipt")
  expect(receipts()).toHaveLength(1)
  await second.tool.prompt(second.session, "and now?")
  expect(receipts()).toHaveLength(1)
})

test("after a restart a turn that had changed nothing gets no receipt", async () => {
  const settings = { mode: "return", full: [check("full")] }
  const first = await start(settings)
  first.provider.script((request) =>
    request.kind === "work" ? { text: "too late", delayMs: 60_000 } : { text: "Test title" },
  )
  await first.tool.api("POST", `/api/session/${first.session}/prompt`, { text: "look" })
  await until(async () => first.sent().length)
  await first.kill()
  const second = await start(settings, { from: first })
  await second.tool.prompt(second.session, "go on")
  expect(await second.receipt()).toBeNull()
})

test("a check that ran when the tool was killed no longer runs in the log after the next start", async () => {
  const settings = { mode: "return", full: [check("wait")] }
  const first = await start(settings, { realLog: true })
  first.provider.script([write("state.txt", "better"), { text: "done" }])
  await first.tool.api("POST", `/api/session/${first.session}/prompt`, { text: "change it" })
  await until(async () => first.runs().length)
  await first.kill()
  const written = () => {
    const folder = path.join(first.tool.project, ".lean")
    const all = [...new Bun.Glob("**/*.jsonl").scanSync({ cwd: folder, dot: true })]
      .flatMap((name) => readFileSync(path.join(folder, name), "utf8").split("\n").filter(Boolean))
      .map((line) => JSON.parse(line))
    return all.filter((line) => line.kind === "check").map((line) => line.status)
  }
  expect(written()).toEqual(["running"])
  const second = await start(settings, { from: first, realLog: true })
  await second.tool.prompt(second.session, "go on")
  expect(written()).toEqual(["running", "failed"])
})

const noShell = [{ action: "shell", resource: "*", effect: "deny" }]

/** Starts a turn that changes the check itself, and waits for the question about it. */
async function questioned(run: Awaited<ReturnType<typeof start>>) {
  run.provider.script([write("check.js", `require("node:fs").appendFileSync("../runs.txt", "changed x\\n")`)])
  await run.tool.api("POST", `/api/session/${run.session}/prompt`, { text: "change it" })
  const route = `/api/session/${run.session}/form`
  const [form] = await until(async () => {
    const forms = (await run.tool.api("GET", route)).data
    return forms.length ? forms : undefined
  })
  return { form, route: `${route}/${form.id}` }
}

test("a check that the agent may not run as a shell command runs only after a yes", async () => {
  const run = await start({ mode: "return", full: [check("full")] }, { permissions: noShell })
  const { form, route } = await questioned(run)
  expect(JSON.stringify(form)).toContain("check.js full")
  expect(run.runs()).toEqual([])
  await run.tool.api("POST", `${route}/reply`, { answer: { answer: "run" } })
  await run.tool.api("POST", `/api/experimental/session/${run.session}/wait`)
  expect(run.runs()).toEqual(["changed"])
  expect((await run.receipt()).verdict).toBe("PROVEN")
})

test.each(["no", "nobody"])("with %s for an answer the check is not run and the receipt says why", async (who) => {
  const run = await start({ mode: "return", full: [check("full")] }, { permissions: noShell })
  const { route } = await questioned(run)
  if (who === "no") await run.tool.api("POST", `${route}/reply`, { answer: { answer: "skip" } })
  else await run.tool.api("DELETE", route)
  await run.tool.api("POST", `/api/experimental/session/${run.session}/wait`)
  expect(run.runs()).toEqual([])
  expect(await run.receipt()).toMatchObject({
    verdict: "UNPROVEN",
    checks: [
      {
        state: "not_run",
        why: `the agent may not run it as a shell command, and ${who === "no" ? "the user said no" : "there was no answer"}`,
      },
    ],
  })
  expect(run.sent()).toHaveLength(2)
})

test("a question that nobody answers ends at the time limit of the checks", async () => {
  const run = await start({ mode: "return", full: [check("full")], timeout_minutes: 0.02 }, { permissions: noShell })
  await questioned(run)
  await run.tool.api("POST", `/api/experimental/session/${run.session}/wait`)
  expect(run.runs()).toEqual([])
  expect((await run.receipt()).checks[0].why).toContain("there was no answer")
})

test("a check that the agent may run as a shell command is not asked about", async () => {
  const run = await start(
    { mode: "report", full: [check("full")] },
    { permissions: [...noShell, { action: "shell", resource: "*check.js*", effect: "allow" }] },
  )
  run.provider.script([write("state.txt", "better"), { text: "done" }])
  await run.tool.prompt(run.session, "change it")
  expect((await run.receipt()).verdict).toBe("PROVEN")
})
