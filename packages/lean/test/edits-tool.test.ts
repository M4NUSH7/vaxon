import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

const allow = { action: "*", resource: "*", effect: "allow" }
const bom = "\uFEFF"

const links = (() => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "vaxon-link-"))
  try {
    writeFileSync(path.join(folder, "target"), "")
    symlinkSync("target", path.join(folder, "link"), "file")
    return true
  } catch {
    return false
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})()

async function start(input: {
  on?: boolean
  model?: string
  files?: Record<string, string>
  permissions?: ReadonlyArray<typeof allow>
  preload?: string
  env?: Readonly<Record<string, string>>
}) {
  const provider = FakeProvider.start()
  open.push(provider.stop)
  const model = input.model ?? "test-model"
  const tool = await TestTool.start({
    files: input.files ?? {},
    preload: input.preload,
    env: { VAXON_FLAGS: "-full_codemode", ...(input.env ?? {}) },
    settings: {
      model: `test/${model}`,
      permissions: [allow, ...(input.permissions ?? [])],
      providers: { test: provider.settings([model]) },
      lean: { edits: { enabled: input.on ?? true } },
    },
  })
  open.push(tool.stop)
  const session = await tool.createSession()
  const text = (name: string) => Bun.file(path.join(tool.project, name)).text()
  const bytes = async (name: string) => new Uint8Array(await Bun.file(path.join(tool.project, name)).arrayBuffer())
  const work = () => provider.requests.filter((request) => request.kind === "work")
  const offered = () => work()[0]!.body.tools!.map((item) => item.function as { name: string; parameters?: any })
  /** What the model was told about its last tool call. */
  const answer = () => JSON.stringify(work().at(-1)!.body.messages!.filter((message) => message.role === "tool"))
  const script = (edit: unknown) => provider.script([{ tools: [{ name: "edit", input: edit }] }, { text: "done" }])
  return { provider, tool, session, text, bytes, offered, answer, script }
}

test("off leaves the engine's edit tool, on offers several edits in one call", async () => {
  const off = await start({ on: false })
  await off.tool.prompt(off.session, "hello")
  expect(off.offered().find((item) => item.name === "edit")!.parameters.properties.edits).toBeUndefined()

  const on = await start({})
  await on.tool.prompt(on.session, "hello")
  expect(on.offered().find((item) => item.name === "edit")!.parameters.properties.edits).toBeDefined()
})

test("a model that edits with patch keeps it and gets no edit tool", async () => {
  const run = await start({ model: "gpt-5" })
  await run.tool.prompt(run.session, "hello")
  const names = run.offered().map((item) => item.name)
  expect(names).toContain("patch")
  expect(names).not.toContain("edit")
})

test("one call changes two files and keeps the byte order mark and line endings", async () => {
  const run = await start({ files: { "a.txt": `${bom}one\r\ntwo\r\n`, "b.txt": "three\n" } })
  run.script({
    path: "a.txt",
    edits: [
      { oldString: "one\ntwo", newString: "one\n2" },
      { path: "b.txt", oldString: "three", newString: "3" },
    ],
  })
  await run.tool.prompt(run.session, "edit")
  expect(run.answer()).toContain("Edited a.txt, b.txt (2 replacements)")
  expect(await run.bytes("a.txt")).toEqual(new TextEncoder().encode(`${bom}one\r\n2\r\n`))
  expect(await run.text("b.txt")).toBe("3\n")
})

test("a failure in the last edit leaves every file as it was and shows the nearest lines", async () => {
  const run = await start({ files: { "a.txt": "one\n", "b.txt": "alpha\nbeta\ngamma\n" } })
  run.script({
    path: "a.txt",
    edits: [
      { oldString: "one", newString: "1" },
      { path: "b.txt", oldString: "alpha\nbeta\ndelta", newString: "x" },
    ],
  })
  await run.tool.prompt(run.session, "edit")
  expect(run.answer()).toContain("No file was changed")
  expect(run.answer()).toContain("2: beta")
  expect(await run.text("a.txt")).toBe("one\n")
  expect(await run.text("b.txt")).toBe("alpha\nbeta\ngamma\n")
})

test("an edit that breaks the syntax is refused", async () => {
  const run = await start({ files: { "a.json": '{\n  "a": 1\n}\n' } })
  run.script({ path: "a.json", oldString: '"a": 1', newString: '"a": 1,,' })
  await run.tool.prompt(run.session, "edit")
  expect(run.answer()).toContain("would not parse")
  expect(await run.text("a.json")).toBe('{\n  "a": 1\n}\n')
})

test("a file that may not be read is not quoted", async () => {
  const run = await start({
    files: { "a.txt": "alpha\nbeta\ngamma\n" },
    permissions: [{ action: "read", resource: "a.txt", effect: "deny" }],
  })
  run.script({ path: "a.txt", oldString: "alpha\nbeta\ndelta", newString: "x" })
  await run.tool.prompt(run.session, "edit")
  expect(run.answer()).toContain("Unable to edit a.txt")
  expect(run.answer()).not.toContain("beta")
})

test.each(["one", "guess"])("without permission to read or edit, the guess %s about the text is not answered", async (guess) => {
  const run = await start({
    files: { "secret.txt": "one\n" },
    permissions: ["read", "edit"].map((action) => ({ action, resource: "secret.txt", effect: "deny" })),
  })
  run.script({
    path: "secret.txt",
    edits: [
      { oldString: guess, newString: "x" },
      { oldString: "impossible", newString: "y" },
    ],
  })
  await run.tool.prompt(run.session, "edit")
  expect(run.answer()).toContain("Permission denied: edit")
  expect(run.answer()).not.toContain("of 2")
  expect(await run.text("secret.txt")).toBe("one\n")
})

test.each(["one", "guess"])("an edit back to the same text does not tell that %s was right", async (guess) => {
  const run = await start({
    files: { "secret.txt": "one\n", "a.txt": "two\n" },
    permissions: ["read", "edit"].map((action) => ({ action, resource: "secret.txt", effect: "deny" })),
  })
  run.script({
    path: "secret.txt",
    edits: [
      { oldString: guess, newString: "a new text" },
      { oldString: "a new text", newString: guess },
      { path: "a.txt", oldString: "two", newString: "2" },
    ],
  })
  await run.tool.prompt(run.session, "edit")
  expect(run.answer()).toContain("Permission denied: edit")
  expect(await run.text("a.txt")).toBe("two\n")
})

test("an edit that fails is asked about first, and without permission to read its number is left out", async () => {
  const run = await start({
    files: { "secret.txt": "one\n" },
    permissions: [
      { action: "read", resource: "secret.txt", effect: "deny" },
      { action: "edit", resource: "*", effect: "ask" },
    ],
  })
  run.script({
    path: "secret.txt",
    edits: [
      { oldString: "one", newString: "x" },
      { oldString: "impossible", newString: "y" },
    ],
  })
  await run.tool.api("POST", `/api/session/${run.session}/prompt`, { text: "edit" })
  const wait = run.tool.api("POST", `/api/experimental/session/${run.session}/wait`).then(() => "idle" as const)
  const route = `/api/session/${run.session}/permission`
  let asked: any[] = []
  while (!asked.length && (await Promise.race([wait, Bun.sleep(100)])) !== "idle")
    asked = (await run.tool.api("GET", route)).data
  expect(asked).toMatchObject([{ action: "edit", resources: ["secret.txt"] }])
  await run.tool.api("POST", `${route}/${asked[0].id}/reply`, { decision: "once" })
  await wait
  expect(run.answer()).toContain("Unable to edit secret.txt. No file was changed.")
  expect(run.answer()).not.toContain("of 2")
})

test("two files with the same text, one named from the project and one from the root, change in one call", async () => {
  const run = await start({ files: { "index.js": "one\n", "pkg/index.js": "one\n" } })
  run.script({
    path: "index.js",
    edits: [
      { oldString: "one", newString: "1" },
      { path: path.join(run.tool.project, "pkg/index.js"), oldString: "one", newString: "2" },
    ],
  })
  await run.tool.prompt(run.session, "edit")
  expect(await run.text("index.js")).toBe("1\n")
  expect(await run.text("pkg/index.js")).toBe("2\n")
})

test("a first line that names the interpreter is added", async () => {
  const run = await start({ files: { "a.js": "const a = 1\n" } })
  run.script({ path: "a.js", oldString: "const a", newString: "#!/usr/bin/env node\nconst a" })
  await run.tool.prompt(run.session, "edit")
  expect(await run.text("a.js")).toBe("#!/usr/bin/env node\nconst a = 1\n")
})

test.each(["once", "reject"])("the user is asked once for all files and %s is obeyed", async (decision) => {
  const run = await start({
    files: { "a.txt": "one\n", "b.txt": "two\n" },
    permissions: [{ action: "edit", resource: "*", effect: "ask" }],
  })
  run.script({
    path: "a.txt",
    edits: [
      { oldString: "one", newString: "1" },
      { path: "b.txt", oldString: "two", newString: "2" },
    ],
  })
  await run.tool.api("POST", `/api/session/${run.session}/prompt`, { text: "edit" })
  const route = `/api/session/${run.session}/permission`
  let asked: any[] = []
  while (!asked.length) {
    asked = (await run.tool.api("GET", route)).data
    if (!asked.length) await Bun.sleep(100)
  }
  expect(asked).toHaveLength(1)
  expect(asked[0]).toMatchObject({ action: "edit", resources: ["a.txt", "b.txt"] })
  expect(await run.text("a.txt")).toBe("one\n")
  await run.tool.api("POST", `${route}/${asked[0].id}/reply`, { decision })
  await run.tool.api("POST", `/api/experimental/session/${run.session}/wait`)
  expect(await run.text("a.txt")).toBe(decision === "once" ? "1\n" : "one\n")
  expect(await run.text("b.txt")).toBe(decision === "once" ? "2\n" : "two\n")
})

test.skipIf(!links)("a link and its target in one call are refused and the file is unchanged", async () => {
  const run = await start({ files: { "real.ts": "one\n" } })
  symlinkSync("real.ts", path.join(run.tool.project, "link.ts"), "file")
  run.script({
    path: "link.ts",
    edits: [
      { oldString: "one", newString: "two" },
      { path: "real.ts", oldString: "one", newString: "three" },
    ],
  })
  await run.tool.prompt(run.session, "edit")
  expect(run.answer()).toContain("Name each file in one way only: link.ts and real.ts are the same file")
  expect(await run.text("real.ts")).toBe("one\n")
})

test("a failed restore is named and the other files are restored", async () => {
  const run = await start({
    files: { "a.txt": "one\n", "b.txt": "two\n", "c.txt": "three\n" },
    preload: path.join(import.meta.dir, "fixture/edits/write-fail.mjs"),
    env: { LEAN_TEST_FAIL_WRITE: "c.txt", LEAN_TEST_FAIL_RESTORE: "a.txt" },
  })
  run.script({
    path: "a.txt",
    edits: [
      { oldString: "one", newString: "1" },
      { path: "b.txt", oldString: "two", newString: "2" },
      { path: "c.txt", oldString: "three", newString: "3" },
    ],
  })
  await run.tool.prompt(run.session, "edit")
  expect(run.answer()).toContain("Unable to write the change; these files could not be restored: a.txt")
  expect(run.answer()).not.toContain("b.txt")
  expect(run.answer()).not.toContain("c.txt")
  expect(await run.text("a.txt")).toBe("1\n")
  expect(await run.text("b.txt")).toBe("two\n")
  expect(await run.text("c.txt")).toBe("three\n")
})

test("a failed write with every file restored keeps the message unchanged", async () => {
  const run = await start({
    files: { "a.txt": "one\n", "b.txt": "two\n", "c.txt": "three\n" },
    preload: path.join(import.meta.dir, "fixture/edits/write-fail.mjs"),
    env: { LEAN_TEST_FAIL_WRITE: "c.txt" },
  })
  run.script({
    path: "a.txt",
    edits: [
      { oldString: "one", newString: "1" },
      { path: "b.txt", oldString: "two", newString: "2" },
      { path: "c.txt", oldString: "three", newString: "3" },
    ],
  })
  await run.tool.prompt(run.session, "edit")
  expect(run.answer()).toContain("Unable to write the change; no file was changed")
  expect(await run.text("a.txt")).toBe("one\n")
  expect(await run.text("b.txt")).toBe("two\n")
  expect(await run.text("c.txt")).toBe("three\n")
})
