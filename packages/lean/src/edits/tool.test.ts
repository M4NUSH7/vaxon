import { expect, test } from "bun:test"
import path from "node:path"
import { Tool } from "@vaxon/schema/tool"
import { Effect, Exit, Cause } from "effect"
import type { Lean } from "../lean"
import { register } from "./index"

const directory = path.resolve("project")

/** The tool as the engine would get it, over files in memory. */
async function setup(files: Record<string, string>, options: { readable?: boolean; stock?: boolean } = {}) {
  const opened: string[][] = []
  const logged: unknown[] = []
  const reads: unknown[] = []
  const added: any[] = []
  const stock = options.stock === false ? undefined : { name: "edit", options: { permission: "edit" } }
  const lean = {
    ctx: {
      location: { directory },
      tool: {
        transform: (callback: (editor: unknown) => void) =>
          Effect.sync(() => callback({ get: () => stock, add: (tool: unknown) => added.push(tool) })),
      },
    },
    host: {
      changeFiles: (paths: string[], _context: unknown, apply: (texts: Map<string, string>) => Effect.Effect<any, any>) =>
        Effect.gen(function* () {
          opened.push(paths)
          const texts = yield* apply(new Map(paths.map((name) => [name, files[name]!])))
          return [...texts].map(([name, text]) => {
            files[name] = text
            return { path: name, patch: "patch", additions: 1, deletions: 1 }
          })
        }),
    },
    services: { log: { write: (entry: unknown) => Effect.sync(() => (logged.push(entry), "")) } },
  } as unknown as Lean
  await Effect.runPromise(Effect.scoped(register(lean)))
  const context = {
    sessionID: "ses_test",
    agent: "build",
    tool: {
      call: (name: string, input: unknown) =>
        Effect.suspend(() => {
          reads.push([name, input])
          return options.readable === false ? Effect.fail(new Tool.Error({ message: "no" })) : Effect.succeed({})
        }),
    },
  }
  const run = async (input: unknown) => {
    const exit = await Effect.runPromiseExit(added[0].execute(input, context))
    if (Exit.isSuccess(exit)) return { output: (exit.value as any).output as string, error: "" }
    return { output: "", error: (Cause.squash(exit.cause) as Error).message }
  }
  return { files, added, opened, logged, reads, run }
}

test("without an edit tool of the engine nothing is added", async () => {
  expect((await setup({}, { stock: false })).added).toEqual([])
})

test("one edit in the engine's own form still works and keeps the engine's permission", async () => {
  const tool = await setup({ "a.txt": "one\n" })
  expect(tool.added[0]).toMatchObject({ name: "edit", options: { permission: "edit" } })
  expect((await tool.run({ path: "a.txt", oldString: "one", newString: "two" })).output).toBe(
    "Edited a.txt (1 replacement)",
  )
  expect(tool.files["a.txt"]).toBe("two\n")
  expect(tool.logged).toEqual([])
})

test("several edits in several files are one change, counted in the log", async () => {
  const tool = await setup({ "a.txt": "one two", "b.txt": "three" })
  const result = await tool.run({
    path: "a.txt",
    edits: [
      { oldString: "one", newString: "1" },
      { path: "b.txt", oldString: "three", newString: "3" },
      { path: "./a.txt", oldString: "two", newString: "2" },
    ],
  })
  expect(result.output).toBe("Edited a.txt, b.txt (3 replacements)")
  expect(tool.opened).toEqual([["a.txt", "b.txt"]])
  expect(tool.files).toMatchObject({ "a.txt": "1 2", "b.txt": "3" })
  expect(tool.logged).toMatchObject([{ kind: "feature", feature: "edits", before: 3, after: 1 }])
})

test("a failing last edit changes no file and says which one it was", async () => {
  const tool = await setup({ "a.txt": "one", "b.txt": "two" })
  const result = await tool.run({
    path: "a.txt",
    edits: [
      { oldString: "one", newString: "1" },
      { path: "b.txt", oldString: "missing", newString: "2" },
    ],
  })
  expect(result.error).toContain("Edit 2 of 2, in b.txt: Could not find oldString")
  expect(result.error).toContain("No file was changed.")
  expect(tool.files).toEqual({ "a.txt": "one", "b.txt": "two" })
  expect(tool.reads).toEqual([["read", { path: "b.txt", limit: 1 }]])
})

test("a file that may not be read is not quoted and nothing is said about its text", async () => {
  const tool = await setup({ "a.txt": "private line one\n" }, { readable: false })
  const result = await tool.run({ path: "a.txt", oldString: "private line two", newString: "x" })
  expect(result.error).toBe("Unable to edit a.txt.")
})

test("an edit that breaks the syntax is refused with the lines around it", async () => {
  const tool = await setup({ "a.ts": "export function f() {\n  return 1\n}\n", "b.txt": "one" })
  const result = await tool.run({
    path: "b.txt",
    edits: [
      { oldString: "one", newString: "two" },
      { path: "a.ts", oldString: "return 1", newString: "return (1" },
    ],
  })
  expect(result.error).toContain("would not parse")
  expect(result.error).toContain("2:   return (1")
  expect(tool.files["b.txt"]).toBe("one")
})

test("a relative and an absolute path to files with the same text are two files", async () => {
  const absolute = path.resolve("elsewhere", "a.txt")
  const tool = await setup({ "a.txt": "one two", [absolute]: "one two" })
  const result = await tool.run({
    path: "a.txt",
    edits: [
      { oldString: "one", newString: "1" },
      { path: absolute, oldString: "two", newString: "2" },
    ],
  })
  expect(result.error).toBe("")
  expect(tool.files).toEqual({ "a.txt": "1 two", [absolute]: "one 2" })
})

test("the number of the failing edit is left out when the file may not be read", async () => {
  const tool = await setup({ "a.txt": "private" }, { readable: false })
  const result = await tool.run({
    path: "a.txt",
    edits: [
      { oldString: "private", newString: "x" },
      { oldString: "impossible", newString: "y" },
    ],
  })
  expect(result.error).toBe("Unable to edit a.txt. No file was changed.")
})

test("a call that mixes both forms, or has neither, is refused before any file is opened", async () => {
  const tool = await setup({ "a.txt": "one" })
  const edit = { oldString: "one", newString: "two" }
  expect((await tool.run({ path: "a.txt", ...edit, edits: [edit] })).error).toContain("not both")
  expect((await tool.run({ path: "a.txt" })).error).toContain("Give oldString and newString")
  expect(tool.opened).toEqual([])
})
