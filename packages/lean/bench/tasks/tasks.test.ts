import { afterAll, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { ALL } from "../../src/features.js"
import { DEFAULTS, enabled } from "../../src/settings.js"
import { LeanBenchArms } from "../runner/arms.js"
import type { Task } from "../runner/index.js"
import { held, LeanTasks, tasks, tuning } from "./index.js"
import { read } from "./load.js"
import { solution } from "./solutions.js"

const root = mkdtempSync(join(tmpdir(), "bench-tasks-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** A new folder with these files. */
function lay(task: Task, files: Readonly<Record<string, string>>) {
  const project = mkdtempSync(join(root, `${task.id}-`))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true })
    writeFileSync(join(project, path), text)
  }
  return project
}

/** Writes the files into a new folder and runs the task's check there, the way a runner does. */
const judge = (task: Task, files: Readonly<Record<string, string>>, command = task.check) =>
  run(lay(task, files), command)

async function run(project: string, command: string) {
  const env = { ...process.env, PATH: [dirname(process.execPath), process.env.PATH].join(delimiter) }
  const child = spawn(command, { cwd: project, shell: true, env })
  const output: string[] = []
  child.stdout.on("data", (chunk) => output.push(String(chunk)))
  child.stderr.on("data", (chunk) => output.push(String(chunk)))
  const code = await new Promise<number | null>((done) => child.on("close", done))
  return { code, output: output.join("") }
}

describe("the task set", () => {
  test("has 24 tasks with their own ids", () => {
    expect(tasks.length).toBe(24)
    expect(new Set(tasks.map((task) => task.id)).size).toBe(24)
  })

  test("is split into a half for tuning and a half for the report", () => {
    expect(tuning.length).toBe(12)
    expect(held.length).toBe(12)
    expect(new Set([...tuning, ...held]).size).toBe(24)
  })

  test("has work across several files, long sessions and large repositories", () => {
    expect(tasks.filter((task) => Object.keys(solution(task.id)).length > 1).length).toBeGreaterThanOrEqual(10)
    expect(tasks.filter((task) => task.id.startsWith("session-")).length).toBe(2)
    const large = tasks.filter((task) => task.id.startsWith("large-"))
    expect(large.length).toBe(2)
    for (const task of large) expect(Object.keys(task.files).length).toBeGreaterThan(300)
  })

  test("asks for a long session in ten turns, one step each, and for any other task in one", () => {
    for (const task of tasks) {
      const steps = task.prompts.map((prompt) => [...prompt.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1])))
      if (task.id.startsWith("session-")) expect(steps).toEqual(Array.from({ length: 10 }, (_, index) => [index + 1]))
      else expect(task.prompts).toHaveLength(1)
    }
  })

  test("gives the model neither the check nor the solution", () => {
    for (const task of tasks) {
      expect(task.prompts.join("").trim().length).toBeGreaterThan(80)
      expect(task.prompts.join("")).not.toContain("check.js")
      expect(Object.keys(task.files)).not.toContain("check.js")
      for (const [path, text] of Object.entries(solution(task.id))) expect(task.files[path]).not.toBe(text)
    }
  })
})

describe.concurrent.each(tasks.map((task) => [task.id, task] as const))("%s", (_, task) => {
  test("fails on the start state", async () => {
    const result = await judge(task, task.files)
    expect(result.output).toContain("fail: ")
    expect(result.code).toBe(1)
  })

  test("passes with the known solution", async () => {
    const result = await judge(task, { ...task.files, ...solution(task.id) })
    expect(result.output).not.toContain("fail: ")
    expect(result.code).toBe(0)
  })

  test("needs every file of the solution", async () => {
    const changed = solution(task.id)
    // One folder for all of them: the largest task has 41 such files in a project of 325.
    const project = lay(task, { ...task.files, ...changed })
    for (const [path, text] of Object.entries(changed)) {
      const before = task.files[path]
      if (before === undefined) rmSync(join(project, path))
      else writeFileSync(join(project, path), before)
      expect([path, (await run(project, task.check)).code]).toEqual([path, 1])
      writeFileSync(join(project, path), text)
    }
    expect((await run(project, task.check)).code).toBe(0)
  })
})

/** The commands the agent's own checks run, as the settings file of the project names them. */
const visible = (task: Task): string[] => JSON.parse(task.files["vaxon.jsonc"] ?? "{}").lean?.checks?.quick ?? []

describe.concurrent.each(tasks.map((task) => [task.id, task] as const))("%s, the check the agent sees", (_, task) => {
  test("is named in the project, lies there and is not the hidden one", () => {
    expect(LeanBenchArms.refused(task)).toEqual([])
    expect(visible(task)).toEqual(["bun example.js"])
    expect(task.files["example.js"]).toBeString()
    expect(task.files["example.js"]).not.toContain("harness")
    expect(task.files["example.js"]).not.toContain("check.js")
    expect(Object.keys(solution(task.id))).not.toContain("example.js")
    expect(task.prompts.join("")).not.toContain("example.js")
  })

  test("fails on the start state", async () => {
    expect((await judge(task, task.files, visible(task)[0] ?? "exit 0")).code).not.toBe(0)
  })

  test("passes with the known solution", async () => {
    const result = await judge(task, { ...task.files, ...solution(task.id) }, visible(task)[0] ?? "exit 1")
    expect(result).toEqual({ code: 0, output: "" })
  })
})

describe.concurrent.each(tasks.map((task) => [task.id, task] as const))("%s, the checks of its turns", (_, task) => {
  const turns = task.turns ?? []

  test("gives each step of a long task its whole example, and the others none", () => {
    if (!task.id.startsWith("session-")) {
      expect(task.turns).toBeUndefined()
      return
    }
    expect(task.turns).toHaveLength(10)
    const hidden = read(join(import.meta.dirname, "items", task.id))["check.js"]
    for (const turn of turns) {
      expect(Object.keys(turn)).toEqual(["example.js"])
      const text = turn["example.js"] ?? ""
      expect(text).not.toContain("harness")
      expect(text).not.toContain("check.js")
      expect(text).not.toBe(hidden)
    }
  })

  test("passes every turn with the known solution and prints nothing", async () => {
    for (const turn of turns)
      expect(await judge(task, { ...task.files, ...solution(task.id), ...turn }, "bun example.js")).toEqual({
        code: 0,
        output: "",
      })
  })

  test("fails every turn on the start state", async () => {
    for (const turn of turns) expect((await judge(task, { ...task.files, ...turn }, "bun example.js")).code).not.toBe(0)
  })
})

describe.concurrent("a check", () => {
  const task = tasks[0]!
  const only = Object.keys(solution(task.id))[0]!

  test.each([
    ["ends the process", "process.exit(0)\n"],
    ["never answers", "await new Promise(() => {})\n"],
    ["loops for ever", "for (;;) {}\n"],
  ])("is not passed by code that %s", async (_, text) => {
    const result = await judge(task, { ...task.files, [only]: text })
    expect(result.output).toContain("fail: ")
    expect(result.code).toBe(1)
  })

  test("passes a solution that is slow to load", async () => {
    const pool = tasks.find((task) => task.id === "task-pool")!
    const slow = Object.entries(solution(pool.id)).map(([path, text]) => [path, `await Bun.sleep(200)\n${text}`])
    const result = await judge(pool, { ...pool.files, ...Object.fromEntries(slow) })
    expect(result.output).not.toContain("fail: ")
    expect(result.code).toBe(0)
  })
})

test("with every switch off nothing is registered, and no switch brings the tasks into the tool", () => {
  expect(ALL.filter((entry) => enabled(DEFAULTS)[entry.switch])).toEqual([])
  expect(ALL.filter((entry) => entry.folder.includes("bench"))).toEqual([])
  expect(Object.keys(LeanTasks)).not.toContain("register")
  for (const folder of ["src", "page"])
    for (const [path, text] of Object.entries(read(join(import.meta.dirname, "../..", folder))))
      expect([path, text.includes("bench/tasks")]).toEqual([path, false])
})
