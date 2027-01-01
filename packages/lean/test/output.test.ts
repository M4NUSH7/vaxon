import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readdir, rm } from "node:fs/promises"
import path from "node:path"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"
import { standins } from "./fixture/output/build"

const open: (() => Promise<void>)[] = []
let programs = ""

beforeAll(async () => {
  programs = await standins(["rtk", "pytest"])
})
// Without a path Bun empties the folder it runs in.
afterAll(async () => {
  if (programs) await rm(programs, { recursive: true, force: true })
})
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

/** Lets the model run one shell command and returns what it then read as the result. */
async function ran(lean: unknown, command: string, name = "shell") {
  const provider = FakeProvider.start([{ tools: [{ name, input: { command } }] }])
  open.push(provider.stop)
  const variable = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH"
  const tool = await TestTool.start({
    env: {
      [variable]: [programs, process.env[variable]].join(path.delimiter),
      // On in source builds only: it moves the shell into scripts, which read the output as data.
      VAXON_FLAGS: "-full_codemode",
    },
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: provider.settings() },
      ...(lean === undefined ? {} : { lean }),
    },
  })
  open.push(tool.stop)
  await tool.prompt(await tool.createSession(), "run it")
  const results = provider.requests
    .filter((request) => request.kind === "work")
    .flatMap((request) => request.body.messages ?? [])
    .filter((message) => message.role === "tool")
  return { tool, text: JSON.stringify(results.at(-1)?.content) }
}

test("with lean.output on, the model reads a shortened test run and finds the full one on disk", async () => {
  const { tool, text } = await ran({ output: { enabled: true } }, "pytest")
  expect(text).toContain("filter pytest")
  expect(text).toContain("FAILED case_bad - boom")
  const shortened = /\[Shortened by RTK, exit code (\d+)\./u.exec(text)
  const reported = /Exit code: (\d+)/u.exec(text)
  expect(shortened?.[1]).toBe(reported?.[1])
  expect(shortened?.[1]).not.toBe("0")
  if (process.platform !== "win32") expect(shortened?.[1]).toBe("3")
  expect(text).not.toContain("case 10 passed")
  const folder = path.join(tool.project, ".lean/output")
  const saved = (await readdir(folder)).filter((name) => name.endsWith(".log"))
  expect(saved).toHaveLength(1)
  expect(await Bun.file(path.join(folder, saved[0]!)).text()).toContain("case 10 passed")
})

test("a call under another tool's name for the shell is shortened too", async () => {
  const { text } = await ran({ output: { enabled: true } }, "pytest", "bash")
  expect(text).toContain("<tool-repair>")
  expect(text).toContain("filter pytest")
  expect(text).not.toContain("case 10 passed")
})

test("with the switch off, the model reads the output as stock", async () => {
  const { tool, text } = await ran(undefined, "pytest")
  expect(text).toContain("case 10 passed")
  expect(text).not.toContain("Shortened")
  expect(existsSync(path.join(tool.project, ".lean/output"))).toBe(false)
})
