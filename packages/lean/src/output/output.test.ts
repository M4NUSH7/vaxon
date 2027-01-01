import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { standins } from "../../test/fixture/output/build"
import { LeanFeatures } from "../features"
import type { Lean } from "../lean"
import { LeanRuntime, notCleaned } from "../runtime"
import { register } from "./index"
import { Rtk } from "./rtk"

const before = process.env.PATH
let programs = ""
let project = ""

beforeAll(async () => {
  programs = await standins(["rtk"])
})
beforeEach(async () => {
  process.env.PATH = programs
  if (project) await rm(project, { recursive: true, force: true })
  project = await mkdtemp(path.join(os.tmpdir(), "vaxon-output-"))
})
afterAll(async () => {
  process.env.PATH = before
  // Without a path Bun empties the folder it runs in.
  for (const folder of [project, programs]) if (folder) await rm(folder, { recursive: true, force: true })
})

const passed = Array.from({ length: 300 }, (_, index) => `case ${index} passed`).join("\n")
const failing = `${passed}\nFAILED case_bad - boom`
const notice = { type: "text" as const, text: "Exit code: 3" }

interface Call {
  readonly command?: string
  readonly output?: string
  readonly exitCode?: number | null
  readonly tool?: string
  readonly codemode?: boolean
  readonly kinds?: ReadonlyArray<string>
  readonly extra?: Readonly<Record<string, unknown>>
  readonly refused?: boolean
  readonly trust?: boolean
  readonly note?: { readonly type: "text"; readonly text: string }
}

async function run(call: Call = {}) {
  const output = call.output ?? failing
  const exitCode = call.exitCode === undefined ? 3 : call.exitCode
  const lines: any[] = []
  let hook: (event: any) => Effect.Effect<void> = () => Effect.void
  const lean = {
    ctx: {
      tool: {
        hook: (_: string, callback: typeof hook) => Effect.sync(() => void (hook = callback)),
      },
    },
    folders: { project, lean: path.join(project, ".lean"), data: project },
    settings: () => ({
      output: { enabled: true, kinds: call.kinds ?? ["test", "build", "log"] },
      trust: { enabled: call.trust ?? false },
    }),
    environment: (_: string, env: unknown) => (call.refused ? Effect.fail(notCleaned("no")) : Effect.succeed(env)),
    services: { log: { write: (line: unknown) => Effect.sync(() => (lines.push(line), "id")) } },
  } as unknown as Lean
  const content = [...(call.note ? [call.note] : []), { type: "text" as const, text: output }, notice]
  const result = { output: { exitCode, output, truncated: false, ...call.extra }, content, metadata: {} }
  const event = {
    tool: call.tool ?? "shell",
    codemode: call.codemode ?? false,
    status: "completed",
    sessionID: "ses_1",
    agent: "build",
    messageID: "msg_1",
    id: "call/../1",
    input: { command: call.command ?? "pytest" },
    result,
  }
  await Effect.runPromise(Effect.scoped(register(lean).pipe(Effect.andThen(Effect.suspend(() => hook(event))))))
  const saved = await readdir(path.join(project, ".lean/output")).catch(() => [] as string[])
  return {
    changed: event.result !== result,
    result: event.result,
    text: event.result.content[0]!.text,
    saved: saved.filter((name) => name.endsWith(".log")),
    lines,
  }
}

test("a failed test run is shortened, keeps its exit code and names the full output", async () => {
  const done = await run()
  expect(done.text).toContain("filter pytest telemetry 1")
  expect(done.text).toContain("FAILED case_bad - boom")
  expect(done.text).not.toContain("case 10 passed")
  expect(done.text).toContain("exit code 3")
  expect(done.result.content[1]).toEqual(notice)
  expect(done.result.output.exitCode).toBe(3)
  expect(done.saved).toHaveLength(1)
  const file = path.join(project, ".lean/output", done.saved[0]!)
  expect(done.text).toContain(`Full output: ${file}`)
  expect(await Bun.file(file).text()).toBe(failing)
  expect(await Bun.file(path.join(project, ".lean/output/.gitignore")).text()).toBe("*\n")
  expect(done.lines).toMatchObject([{ kind: "feature", feature: "output", basis: "estimated" }])
  expect(done.lines[0].after).toBeLessThan(done.lines[0].before)
})

test("a note the engine puts before the output stays where it is", async () => {
  const note = { type: "text" as const, text: 'There is no "bash" tool, so this ran as "shell".' }
  const done = await run({ note })
  expect(done.result.content).toHaveLength(3)
  expect(done.result.content[0]).toEqual(note)
  expect(done.result.content[1]!.text).toContain("filter pytest")
  expect(done.result.content[1]!.text).not.toContain("case 10 passed")
  expect(done.result.content[2]).toEqual(notice)
})

test("with the switch off nothing is registered, and switching it on registers one hook", async () => {
  const hooks = (value: unknown) =>
    Effect.gen(function* () {
      const seen: string[] = []
      const runtime = yield* LeanRuntime.make({
        folders: { project, lean: path.join(project, ".lean"), data: project },
        sources: Effect.succeed([{ scope: "user", value }]),
        write: () => Effect.void,
        // The first stage needs nothing else of the engine.
        features: LeanFeatures.ALL.filter((feature) => feature.folder === "output").map((feature) => ({
          ...feature,
          stage: "first" as const,
        })),
      })
      const ctx = { tool: { hook: (name: string) => Effect.sync(() => void seen.push(name)) } }
      yield* runtime.run("first", ctx as never, {} as never)
      return seen
    }).pipe(Effect.scoped, Effect.runPromise)
  expect(await hooks({})).toEqual([])
  expect(await hooks({ output: { enabled: false } })).toEqual([])
  expect(await hooks({ output: { enabled: true } })).toEqual(["execute.after"])
})

test("a failed run keeps its last lines when the filter misses the failure", async () => {
  const done = await run({ output: `hide the failure\n${failing}` })
  expect(done.text).toContain("Last lines:")
  expect(done.text).toContain("FAILED case_bad - boom")
  const green = await run({ output: passed, exitCode: 0 })
  expect(green.text).not.toContain("Last lines:")
})

test("secrets are removed from the saved output", async () => {
  const key = `sk-ant-api03-${"a1B2".repeat(20)}`
  const done = await run({ output: `${failing}\nANTHROPIC_API_KEY=${key}` })
  const text = await Bun.file(path.join(project, ".lean/output", done.saved[0]!)).text()
  expect(text).toContain("case 10 passed")
  expect(text).not.toContain(key)
})

test("output the engine cut is read from its own file and keeps that path", async () => {
  const file = path.join(project, "engine.out")
  await writeFile(file, failing)
  const done = await run({ output: passed, extra: { truncated: true, fullOutputPath: file } })
  expect(done.text).toContain("FAILED case_bad - boom")
  expect(done.text).toContain(`Full output: ${file}`)
  expect(done.saved).toEqual([])
  const gone = await run({ output: passed, extra: { truncated: true, fullOutputPath: `${file}.gone` } })
  expect(gone.changed).toBe(false)
})

test("everything else stays as stock", async () => {
  const calls: ReadonlyArray<Call> = [
    { command: "cat test.log" },
    { tool: "read" },
    { codemode: true },
    { kinds: ["build", "log"] },
    { exitCode: null },
    { extra: { shellID: "sh_1" } },
    { extra: { killed: "lost" } },
    { output: "1 passed", exitCode: 0 },
    { output: `break the filter\n${failing}` },
    { refused: true },
  ]
  for (const call of calls) {
    const done = await run(call)
    expect([call, done.changed, done.saved, done.lines]).toEqual([call, false, [], []])
  }
})

test("without RTK the command's output stays as stock", async () => {
  process.env.PATH = project
  const done = await run()
  expect(done.changed).toBe(false)
  expect(done.saved).toEqual([])
})

test("a program named like RTK in the project is not used", async () => {
  const cwd = process.cwd()
  // From inside the folder of the programs, so that no relative path has to cross a drive.
  process.chdir(programs)
  try {
    process.env.PATH = [".", path.join("..", path.basename(programs))].join(path.delimiter)
    expect(await Effect.runPromise(Rtk.find)).toBeUndefined()
  } finally {
    process.chdir(cwd)
  }
})

test("saved outputs older than a week are removed", async () => {
  const folder = path.join(project, ".lean/output")
  await mkdir(folder, { recursive: true })
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  for (const name of ["old.log", "new.log"]) await writeFile(path.join(folder, name), "x")
  await utimes(path.join(folder, "old.log"), old, old)
  expect((await run({ command: "ls" })).saved).toEqual(["new.log"])
})

test("a link in the folder is never deleted or written through", async () => {
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  const logs = path.join(project, "logs")
  const lean = path.join(project, ".lean")
  await mkdir(logs)
  await writeFile(path.join(logs, "theirs.log"), "x")
  await utimes(path.join(logs, "theirs.log"), old, old)
  await mkdir(lean)
  await symlink(logs, path.join(lean, "output"), "junction")
  expect((await run()).changed).toBe(false)
  expect(await readdir(logs)).toEqual(["theirs.log"])
})

test.skipIf(process.platform === "win32")("files in the folder that are links are left alone", async () => {
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  const mine = path.join(project, "mine")
  const folder = path.join(project, ".lean/output")
  await mkdir(folder, { recursive: true })
  await writeFile(mine, "keep")
  await utimes(mine, old, old)
  await symlink(mine, path.join(folder, ".gitignore"))
  await symlink(mine, path.join(folder, "old.log"))
  expect((await run()).changed).toBe(false)
  expect(await Bun.file(mine).text()).toBe("keep")
  expect((await readdir(folder)).toSorted()).toEqual([".gitignore", "old.log"])
})

test("an output folder that came with the project is moved aside, and nothing in it is deleted", async () => {
  const folder = path.join(project, ".lean/output")
  await mkdir(folder, { recursive: true })
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  await writeFile(path.join(folder, "old.log"), "x")
  await utimes(path.join(folder, "old.log"), old, old)
  const done = await run({ trust: true })
  expect(done.saved).toHaveLength(1)
  const moved = (await readdir(project)).find((name) => name.startsWith(".lean.unknown-"))
  expect(moved).toBeString()
  expect(await readdir(path.join(project, moved!, "output"))).toEqual(["old.log"])
})

test.skipIf(process.platform === "win32")("only the user can read the saved output", async () => {
  await mkdir(path.join(project, ".lean/output"), { recursive: true, mode: 0o755 })
  const done = await run()
  const mode = async (name: string) => ((await stat(path.join(project, ".lean", name))).mode & 0o777).toString(8)
  expect([await mode("."), await mode("output"), await mode(`output/${done.saved[0]}`)]).toEqual(["700", "700", "600"])
})
