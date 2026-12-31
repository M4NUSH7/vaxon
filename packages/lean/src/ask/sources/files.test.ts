import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import type { Access } from "../source"
import { LeanAskCode } from "./code"
import { LeanAskDocs } from "./docs"
import { LeanAskFiles } from "./files"

let top: string
let root: string

beforeEach(async () => {
  top = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "lean-ask-")))
  root = path.join(top, "project")
  await fs.mkdir(root)
})
afterEach(() => fs.rm(top, { recursive: true, force: true }))

async function put(name: string, content: string | Buffer) {
  await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
  await fs.writeFile(path.join(root, name), content)
}

/** `count` lines of filler, with the text of `special` at its line number. */
const numbered = (count: number, special: Record<number, string>, end = "\n") =>
  Array.from({ length: count }, (_, i) => (special[i + 1] ?? `filler ${i + 1}`) + end).join("")

interface Options {
  readonly path?: string
  readonly mayRead?: (name: string) => boolean
}

/** Searches and notes, in order, what was asked and what was opened. */
async function run(files: readonly string[], queries: readonly string[], options: Options = {}) {
  const events: string[] = []
  const open = fs.open
  const opens = spyOn(fs, "open").mockImplementation((file, ...rest) => {
    events.push(`open ${path.relative(root, String(file)).split(path.sep).join("/")}`)
    return open(file, ...rest)
  })
  const reads = spyOn(fs, "readFile")
  try {
    const found = await Effect.runPromise(
      LeanAskFiles.search({
        root,
        files: Effect.succeed(files),
        queries,
        path: options.path,
        mayRead: (name) =>
          Effect.sync(() => {
            events.push(`ask ${name}`)
            return options.mayRead?.(name) ?? true
          }),
      }),
    )
    expect(reads).not.toHaveBeenCalled()
    return { ...found, events, opened: events.filter((event) => event.startsWith("open ")) }
  } finally {
    opens.mockRestore()
    reads.mockRestore()
  }
}

const refs = (found: { readonly passages: readonly { readonly ref: string }[] }) =>
  found.passages.map((passage) => passage.ref)

test("returns the place of a hit with its line number, exactly as it stands in the file", async () => {
  const text = numbered(3000, { 2000: "The Retry Budget is three" }, "\r\n")
  await put("src/a.ts", text)
  const found = await run(["src/a.ts"], ["what is the retry budget"])
  expect(found.passages).toHaveLength(1)
  const passage = found.passages[0]
  expect(passage.ref).toBe("src/a.ts")
  const lines = passage.text.split("\r\n")
  expect(lines[2000 - passage.firstLine]).toBe("The Retry Budget is three")
  expect(lines[0]).toBe(`filler ${passage.firstLine}`)
  expect(text).toContain(passage.text)
  expect(found.notSearched).toEqual([])
})

test("a place has at most 80 lines, also when every line is a hit", async () => {
  await put("a.ts", numbered(500, {}))
  const found = await run(["a.ts"], ["filler"])
  expect(found.passages.length).toBeGreaterThan(1)
  for (const passage of found.passages) {
    const lines = passage.text.trimEnd().split("\n")
    expect(lines.length).toBeLessThanOrEqual(80)
    expect(lines[0]).toBe(`filler ${passage.firstLine}`)
  }
  const seen = new Set(found.passages.flatMap((passage) => passage.text.trimEnd().split("\n")))
  expect(seen.size).toBe(500)
})

test("hits far from each other are two places", async () => {
  await put("a.ts", numbered(400, { 1: "budget one", 400: "budget two" }))
  const found = await run(["a.ts"], ["budget"])
  expect(found.passages.map((passage) => passage.firstLine)).toEqual([1, 390])
  expect(found.passages[1].text.endsWith("budget two\n")).toBe(true)
})

test("the place with the most of the rarer words of all wordings comes first, at most 20 places", async () => {
  const many = Array.from({ length: 30 }, (_, i) => `n${i}.ts`)
  for (const name of many) await put(name, "the common words\n")
  await put("z.ts", "the common escalation\n")
  const found = await run([...many, "z.ts"], ["the common thing", "ESCALATION"])
  expect(found.passages).toHaveLength(20)
  expect(refs(found)[0]).toBe("z.ts")
})

test("a file whose name holds the word is found by its first lines", async () => {
  await put("src/escalate.ts", numbered(200, {}))
  await put("src/other.ts", numbered(200, {}))
  const found = await run(["src/escalate.ts", "src/other.ts"], ["where does it escalate"])
  expect(found.passages.map((passage) => [passage.ref, passage.firstLine])).toEqual([["src/escalate.ts", 1]])
  expect(found.passages[0].text.trimEnd().split("\n")).toHaveLength(80)
})

test("a file is asked for before it is opened, and a refused one is never opened", async () => {
  await put("open.ts", "budget\n")
  await put("shut.ts", "budget\n")
  const found = await run(["open.ts", "shut.ts"], ["budget"], { mayRead: (name) => name !== "shut.ts" })
  expect(refs(found)).toEqual(["open.ts"])
  expect(found.opened).toEqual(["open open.ts"])
  expect(found.events.indexOf("ask open.ts")).toBeLessThan(found.events.indexOf("open open.ts"))
  expect(found.events).toContain("ask shut.ts")
  expect(found.notSearched).toEqual(["shut.ts: may not be read"])
})

test("files with secrets are never opened, also when everything may be read", async () => {
  const secret = [".env", "app/.env.local", "tls/server.pem", "tls/Server.KEY"]
  for (const name of secret) await put(name, "budget\n")
  await put("environment.ts", "budget\n")
  const found = await run([...secret, "environment.ts"], ["budget"])
  expect(found.opened).toEqual(["open environment.ts"])
  expect(found.notSearched).toEqual(secret.map((name) => `${name}: never opened, it may hold secrets`))
})

test("a link is judged by what it leads to", async () => {
  await put("shut/a.ts", "budget\n")
  await fs.mkdir(path.join(top, "other"))
  await fs.writeFile(path.join(top, "other", "a.ts"), "budget\n")
  await fs.symlink(path.join(root, "shut"), path.join(root, "inner"), "junction")
  await fs.symlink(path.join(top, "other"), path.join(root, "outer"), "junction")
  const found = await run(["inner/a.ts", "outer/a.ts", "../other/a.ts"], ["budget"], {
    mayRead: (name) => !name.startsWith("shut/"),
  })
  expect(found.passages).toEqual([])
  expect(found.opened).toEqual([])
  expect(found.notSearched).toEqual([
    "inner/a.ts: may not be read",
    "outer/a.ts: outside the project",
    "../other/a.ts: outside the project",
  ])
  // Making a link to a file needs extra rights on Windows.
  if (process.platform !== "win32") {
    await put(".env", "budget\n")
    await fs.symlink(path.join(root, ".env"), path.join(root, "plain.ts"))
    const linked = await run(["plain.ts"], ["budget"])
    expect(linked.opened).toEqual([])
    expect(linked.notSearched).toEqual(["plain.ts: never opened, it may hold secrets"])
  }
})

test("a binary file, one over 5 MB and one that is gone are named", async () => {
  await put("late.ts", Buffer.concat([Buffer.from("budget\n".padEnd(8000, "x")), Buffer.from([0])]))
  await put("binary.ts", Buffer.concat([Buffer.from("budget\n".padEnd(7999, "x")), Buffer.from([0])]))
  await put("big.ts", Buffer.alloc(5_000_001, "budget\n"))
  const found = await run(["binary.ts", "late.ts", "big.ts", "gone.ts"], ["budget"])
  expect(refs(found)).toEqual(["late.ts"])
  expect(found.opened).not.toContain("open big.ts")
  expect(found.notSearched).toEqual(["binary.ts: binary", "big.ts: over 5 MB", "gone.ts: not there"])
})

test("a path narrows the search to one file or folder", async () => {
  for (const name of ["src/a.ts", "src/deep/b.ts", "src2/c.ts"]) await put(name, "budget\n")
  const files = ["src/a.ts", "src/deep/b.ts", "src2/c.ts"]
  const folder = await run(files, ["budget"], { path: "./src/" })
  expect(refs(folder)).toEqual(["src/a.ts", "src/deep/b.ts"])
  expect(folder.opened).toHaveLength(2)
  expect(refs(await run(files, ["budget"], { path: path.join(root, "src2", "c.ts") }))).toEqual(["src2/c.ts"])
  expect(refs(await run(files, ["budget"], { path: "." }))).toEqual(files)
  const gone = await run(files, ["budget"], { path: "src3" })
  expect(gone.notSearched).toEqual(["src3: not there"])
  await put("hidden.ts", "budget\n")
  const unlisted = await run(files, ["budget"], { path: "hidden.ts" })
  expect(unlisted.notSearched).toEqual(["hidden.ts: holds no file of this source"])
})

test("a path that leaves the project is refused, also through a link", async () => {
  await fs.mkdir(path.join(top, "other"))
  await fs.writeFile(path.join(top, "other", "a.ts"), "budget\n")
  await fs.symlink(path.join(top, "other"), path.join(root, "link"), "junction")
  await put("a.ts", "budget\n")
  for (const target of ["link", "link/a.ts", "../other", "../missing", path.join(top, "other")]) {
    const found = await run(["a.ts", "link/a.ts"], ["budget"], { path: target })
    expect(found.passages).toEqual([])
    expect(found.events).toEqual([])
    expect(found.notSearched).toEqual([`${target}: outside the project`])
  }
})

test("a question without a word to search for says that nothing was searched", async () => {
  await put("a.ts", "budget\n")
  const found = await run(["a.ts"], ["is 42 ok"])
  expect(found.opened).toEqual([])
  expect(found.notSearched).toEqual(["everything: the question has no word of 3 letters or more"])
})

test("documents and code share the files of a project between them", async () => {
  const documents = ["README.MD", "a.mdx", "b.txt", "c.rst", "d.adoc"]
  const other = ["a.ts", "settings.json", "Makefile"]
  for (const name of [...documents, ...other]) await put(name, "budget\n")
  await put("shut.md", "budget\n")
  const access: Access = { session: "s", agent: "a", mayRead: (name) => Effect.succeed(name !== "shut.md") }
  const files = Effect.succeed([...documents, ...other, "shut.md"])
  const docs = LeanAskDocs.docs(root, files, access)
  const code = LeanAskCode.code(root, files, access)
  expect([docs.name, code.name]).toEqual(["docs", "code"])
  expect(docs.holds).toBe("the project's documents: plans, decisions, guides and README files")
  expect(code.holds).toBe("the source code, tests and settings of the project")
  const read = await Effect.runPromise(docs.find(["budget"]))
  expect(refs(read)).toEqual(documents)
  expect(read.notSearched).toEqual(["shut.md: may not be read"])
  expect(refs(await Effect.runPromise(code.find(["budget"])))).toEqual(other)
  expect(refs(await Effect.runPromise(code.find(["budget"], "a.ts")))).toEqual(["a.ts"])
})
