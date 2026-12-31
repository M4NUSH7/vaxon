import { afterEach, expect, test } from "bun:test"
import { Option } from "effect"
import { existsSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { LeanAnswered } from "../src/answered"
import { LeanLines } from "../src/lines"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"

const open: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

const CHECK = `process.exit(require("node:fs").readFileSync("state.txt", "utf8").includes("bad") ? 1 : 0)`
const checks = { mode: "report", quick: [`"${process.execPath}" check.js`] }
const write = (file: string, content: string) => ({ tools: [{ name: "write", input: { path: file, content } }] })

async function start(lean: Record<string, unknown>, options: { files?: Record<string, string>; edit?: string } = {}) {
  const provider = FakeProvider.start()
  open.push(provider.stop)
  const tool = await TestTool.start({
    files: { "check.js": CHECK, "state.txt": "good", ...options.files },
    settings: {
      model: "test/test-model",
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: options.edit ?? "allow" },
      ],
      providers: { test: provider.settings(["test-model"]) },
      lean,
    },
  })
  open.push(tool.stop)
  return { provider, tool }
}

async function logged(project: string): Promise<LeanLines.Line[]> {
  const folder = path.join(project, ".lean/sessions")
  if (!existsSync(folder)) return []
  const lines = new Map<string, LeanLines.Line>()
  for (const name of await readdir(folder)) {
    const text = await readFile(path.join(folder, name), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    // A session's file gets its final name with the title, so a listed name can be gone: then the folder is read again.
    if (text === undefined) return logged(project)
    for (const row of text.split("\n").filter(Boolean)) {
      const line = Option.getOrThrow(LeanLines.decode(row))
      lines.set(`${line.session}/${line.id}`, line)
    }
  }
  return [...lines.values()]
}

async function until<A>(read: () => Promise<A>, done: (value: A) => boolean) {
  while (true) {
    const value = await read()
    if (done(value)) return value
    await Bun.sleep(50)
  }
}

const stopped = (lines: LeanLines.Line[]) => lines.some((line) => line.kind === "stop")

test("vaxon run ends with the result of the checks, and the model never reads it", async () => {
  const { provider, tool } = await start({ checks })
  provider.script([write("state.txt", "bad"), { text: "all done" }, write("other.txt", "x"), { text: "again" }])
  const first = await tool.run(["run", "change it"])
  expect(first.text).toContain("all done")
  expect(first.text).toContain("Checks: UNPROVEN: failed: ")
  expect(first.text).toContain("check.js")
  expect(first.code).toBe(0)
  await tool.run(["run", "--continue", "once more"])
  expect(JSON.stringify(provider.requests.map((request) => request.body))).not.toContain("Checks: UNPROVEN")
})

test("the line names the test files that were removed", async () => {
  const { provider, tool } = await start({ checks }, { files: { "a.test.ts": "test('a', () => {})\n" } })
  provider.script([
    { tools: [{ name: "shell", input: { command: "rm a.test.ts", description: "remove" } }] },
    { text: "ok" },
  ])
  const result = await tool.run(["run", "change it"])
  expect(result.text).toMatch(/Checks: .*tests removed or weakened: .*a\.test\.ts/)
})

test("with the checks off no line is shown", async () => {
  const { provider, tool } = await start({})
  provider.script([write("state.txt", "bad"), { text: "all done" }])
  const result = await tool.run(["run", "change it"])
  expect(result.text).toContain("all done")
  expect(result.text).not.toContain("Checks:")
})

test("a title that did not arrive ends as failed with the turn", async () => {
  const { provider, tool } = await start({ log: { enabled: true } })
  provider.script((request) => (request.kind === "title" ? { status: 400, text: "no" } : { text: "done" }))
  await tool.prompt(await tool.createSession(), "go")
  const lines = await until(() => logged(tool.project), stopped)
  expect(lines.find((line) => line.kind === "model" && line.purpose === "title")).toMatchObject({ status: "failed" })
  expect(lines.filter((line) => line.status === "running")).toEqual([])
})

test("an approval of run --auto is logged as automatic", async () => {
  const { provider, tool } = await start({ log: { enabled: true } }, { edit: "ask" })
  provider.script([write("note.txt", "hi"), { text: "written" }])
  await tool.run(["run", "--auto", "change it"])
  const lines = await until(() => logged(tool.project), stopped)
  expect(lines.filter((line) => line.kind === "approval")).toMatchObject([{ answer: "once", by: "automatic" }])
})

for (const [name, headers, by] of [
  ["without a mark", {}, "user"],
  ["with an unknown mark", { [LeanAnswered.HEADER]: "someone" }, "user"],
  ["with the mark", LeanAnswered.headers(), "automatic"],
] as const)
  test(`a reply ${name} is logged as ${by}`, async () => {
    const { provider, tool } = await start({ log: { enabled: true } }, { edit: "ask" })
    provider.script([write("note.txt", "hi"), { text: "written" }])
    const session = await tool.createSession()
    await tool.api("POST", `/api/session/${session}/prompt`, { text: "go" })
    const asked = await until(
      async () => (await tool.api("GET", `/api/session/${session}/permission`)).data as { id: string }[],
      (all) => all.length > 0,
    )
    const response = await fetch(`${tool.url}/api/session/${session}/permission/${asked[0]!.id}/reply`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`vaxon:${tool.password}`).toString("base64")}`,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify({ decision: "once" }),
    })
    expect(response.status).toBe(204)
    const lines = await until(() => logged(tool.project), stopped)
    expect(lines.filter((line) => line.kind === "approval")).toMatchObject([{ answer: "once", by }])
  })
