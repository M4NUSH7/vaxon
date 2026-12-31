import { afterEach, expect, test } from "bun:test"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { LeanFolder } from "./folder"
import { DEFAULTS } from "./settings"
import { LeanSqlite } from "./sqlite"
import { LeanTrust } from "./trust"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function start(trust = false) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lean-folder-")))
  roots.push(root)
  const folders = {
    project: path.join(root, "project"),
    lean: path.join(root, "project/.lean"),
    data: path.join(root, "data"),
  }
  mkdirSync(folders.project)
  const lines: string[] = []
  const make = () =>
    LeanFolder.make({ folders, settings: () => ({ ...DEFAULTS, trust: { enabled: trust } }) }, (line) =>
      lines.push(line),
    )
  const git = (...args: string[]) => {
    const ran = Bun.spawnSync(["git", ...args], { cwd: folders.project })
    if (ran.exitCode !== 0) throw new Error(ran.stderr.toString())
  }
  const put = (name: string, text: string) => {
    mkdirSync(path.dirname(path.join(folders.lean, name)), { recursive: true })
    writeFileSync(path.join(folders.lean, name), text)
  }
  const moved = () => readdirSync(folders.project).filter((name) => name.startsWith(".lean.unknown-"))
  return { root, folders, lines, make, git, put, moved }
}

const mode = (file: string) => (statSync(file).mode & 0o777).toString(8)

test("a folder this tool made is known again, and nothing is left beside it", () => {
  const it = start(true)
  expect(it.make().has()).toBe(false)
  expect(existsSync(it.folders.lean)).toBe(false)
  it.make().prepare("sessions")
  it.put("sessions/a.jsonl", "kept")
  expect(it.make().has("sessions/a.jsonl")).toBe(true)
  expect(readdirSync(it.folders.project)).toEqual([".lean"])
  expect(it.lines).toEqual([])
})

test("a folder with an id that is not in the user's data is moved aside whole, and the user is told once", () => {
  for (const id of ["../../data", "0b9d1a52-7f0e-4a35-8f8e-0c8c3f0f6a11", undefined]) {
    const it = start(true)
    if (id) it.put("id", id)
    it.put("memory.db", "facts of somebody else")
    const folder = it.make()
    expect(folder.has("memory.db")).toBe(false)
    folder.prepare()
    folder.prepare()
    expect(it.make().has("memory.db")).toBe(false)
    const [name, ...others] = it.moved()
    expect(others).toEqual([])
    expect(readFileSync(path.join(it.folders.project, name!, "memory.db"), "utf8")).toBe("facts of somebody else")
    expect(it.lines).toHaveLength(1)
    expect(it.lines[0]).toContain(name!)
    expect(it.lines[0]).not.toContain("\n")
  }
})

test("several features of one project tell the user once", async () => {
  const it = start(true)
  it.put("memory.db", "facts of somebody else")
  const seen: string[] = []
  const lean = { folders: it.folders, settings: () => DEFAULTS }
  await Effect.runPromise(
    Effect.all([LeanFolder.open(lean), LeanFolder.open(lean)]).pipe(
      Effect.provideService(LeanTrust.Current, { notice: (line) => void seen.push(line) }),
    ),
  )
  expect(seen).toHaveLength(1)
  expect(seen[0]).toContain(it.moved()[0]!)
})

test("a folder from before the id is kept only when git tracks nothing in it and the project may be trusted", () => {
  const old = (trust: boolean, prepare: (it: ReturnType<typeof start>) => void = () => {}) => {
    const it = start(trust)
    it.put("memory.db", "old facts")
    prepare(it)
    const kept = it.make().has("memory.db")
    // The answer stays the same for the next start.
    expect(it.make().has("memory.db")).toBe(kept)
    expect(it.moved()).toHaveLength(kept ? 0 : 1)
    return kept
  }
  const yes = (hashes: string[]) => (it: ReturnType<typeof start>) => {
    mkdirSync(it.folders.data)
    writeFileSync(path.join(it.folders.data, "trust.json"), JSON.stringify({ [it.folders.project]: hashes }))
  }
  expect(old(false)).toBe(true)
  expect(old(true)).toBe(false)
  expect(old(true, yes([]))).toBe(false)
  expect(old(true, yes(["hash"]))).toBe(true)
  // A yes to the programs of the repository says nothing about what came with the project.
  expect(old(true, yes(["git-one", "git-two"]))).toBe(false)
  expect(old(true, yes(["git-one", "hash"]))).toBe(true)
  expect(old(false, (it) => it.git("init", "-q"))).toBe(true)
  const tracked = (it: ReturnType<typeof start>) => (it.git("init", "-q"), it.git("add", "-f", ".lean/memory.db"))
  expect(old(false, tracked)).toBe(false)
  expect(old(true, (it) => (yes(["hash"])(it), tracked(it)))).toBe(false)
  // Git cannot say, so nobody knows.
  expect(old(false, (it) => writeFileSync(path.join(it.folders.project, ".git"), "broken"))).toBe(false)
})

test("a folder moved aside stays out of the next commit, and its own ignore file is kept", () => {
  const it = start(true)
  it.put(".gitignore", "!*\n")
  it.put("sessions/a.jsonl", "a prompt")
  it.make().prepare()
  const moved = path.join(it.folders.project, it.moved()[0]!)
  expect(readFileSync(path.join(moved, ".gitignore"), "utf8")).toBe("*\n")
  expect(readFileSync(path.join(moved, ".gitignore.unknown"), "utf8")).toBe("!*\n")
})

test("a link in place of the folder is moved aside and its target is left alone", () => {
  const it = start()
  const target = path.join(it.root, "target")
  mkdirSync(target)
  symlinkSync(target, it.folders.lean, "junction")
  it.make().prepare("sessions")
  expect(readdirSync(target)).toEqual([])
  expect(lstatSync(it.folders.lean).isDirectory()).toBe(true)
  expect(lstatSync(path.join(it.folders.project, it.moved()[0]!)).isSymbolicLink()).toBe(true)
})

test("nothing below the folder is reached through a link", () => {
  const it = start()
  const folder = it.make()
  folder.prepare()
  const target = path.join(it.root, "target")
  mkdirSync(target)
  symlinkSync(target, path.join(it.folders.lean, "output"), "junction")
  expect(() => folder.prepare("output")).toThrow("link")
  expect(() => folder.file("output/a.log")).toThrow("link")
  expect(() => folder.file("../port.ts")).toThrow("outside")
  symlinkSync(path.join(target, "db"), path.join(it.folders.lean, "index.db"), "junction")
  expect(() => folder.database("index.db")).toThrow("link")
  symlinkSync(path.join(target, "db"), path.join(it.folders.lean, "memory.db-journal"), "junction")
  expect(() => folder.database("memory.db")).toThrow("link")
  expect(readdirSync(target)).toEqual([])

  rmSync(path.join(it.folders.lean, ".gitignore"))
  const ignore = path.join(target, "ignore")
  mkdirSync(ignore)
  symlinkSync(ignore, path.join(it.folders.lean, ".gitignore"), "junction")
  expect(() => folder.prepare()).toThrow("link")
  expect(readdirSync(ignore)).toEqual([])
})

test("an ignore file that lets the folder into a commit is written again", () => {
  const it = start()
  const folder = it.make()
  const file = path.join(folder.prepare(), ".gitignore")
  for (const text of ["!*\n", "", "*\n!memory.db\n"]) {
    writeFileSync(file, text)
    it.make().prepare()
    expect(readFileSync(file, "utf8")).toBe("*\n")
  }
})

test.skipIf(process.platform === "win32")(
  "only the user can read the folder and what is in it, also what was there",
  () => {
    const it = start()
    it.put("sessions/a.jsonl", "a prompt")
    it.put("memory.db", "")
    const folder = it.make()
    folder.prepare("sessions")
    folder.file("sessions/a.jsonl")
    folder.database("memory.db")
    folder.database("index.db")
    expect(mode(it.folders.lean)).toBe("700")
    expect(mode(path.join(it.folders.lean, "sessions"))).toBe("700")
    for (const name of ["id", ".gitignore", "sessions/a.jsonl", "memory.db", "index.db"])
      expect([name, mode(path.join(it.folders.lean, name))]).toEqual([name, "600"])
  },
)

test.skipIf(process.platform === "win32")("a database is only for the user, wherever it is", () => {
  const it = start()
  const [made, old] = [path.join(it.root, "made.db"), path.join(it.root, "old.db")]
  writeFileSync(old, "", { mode: 0o644 })
  for (const file of [made, old]) {
    LeanSqlite.open(file).close()
    expect(mode(file)).toBe("600")
  }
})

const note = (it: ReturnType<typeof start>) =>
  readFileSync(
    path.join(it.folders.data, "lean-folders", readFileSync(path.join(it.folders.lean, "id"), "utf8")),
    "utf8",
  )

test("only an adopted folder says so, until a database in it was opened as its own", () => {
  const made = start()
  made.make().prepare()
  expect(note(made)).toBe("")

  const it = start()
  it.put("memory.db", "old facts")
  it.make().prepare()
  expect(note(it)).toBe("adopted")
  const seen = () => it.make().owned("memory.db", ({ adopted, owner }) => ({ adopted, owner }))
  expect(() =>
    it.make().owned("memory.db", () => {
      throw new Error("not opened")
    }),
  ).toThrow("not opened")
  const owner = readFileSync(path.join(it.folders.lean, "id"), "utf8")
  expect(seen()).toEqual({ adopted: true, owner })
  expect(note(it)).toBe("")
  expect(seen()).toEqual({ adopted: false, owner })
})

test("a database is moved aside with the files beside it, never over one that was moved before", () => {
  const it = start()
  const folder = it.make()
  folder.prepare()
  const sides = ["", "-journal", "-wal", "-shm"]
  for (const round of ["first", "second"]) {
    for (const side of sides) it.put(`memory.db${side}`, round + side)
    folder.owned("memory.db", ({ file, aside }) => {
      aside()
      expect(readFileSync(file, "utf8")).toBe("")
    })
  }
  const moved = readdirSync(it.folders.lean).filter((name) => name.startsWith("memory.db.unknown-"))
  const read = moved.map((name) => readFileSync(path.join(it.folders.lean, name), "utf8"))
  expect(read.toSorted()).toEqual(["first", "second"].flatMap((round) => sides.map((side) => round + side)).toSorted())
  expect(it.lines).toHaveLength(2)
  expect(it.lines[0]).toContain("memory.db.unknown-")
  expect(it.lines[0]).not.toContain("\n")
})

test("a database that cannot be moved aside is not used, and the user is told", () => {
  const it = start()
  const folder = it.make()
  folder.prepare()
  it.put("memory.db-wal", "theirs")
  expect(() =>
    folder.owned("memory.db", ({ file, aside }) => {
      rmSync(file)
      aside()
    }),
  ).toThrow("memory.db")
  expect(it.lines).toHaveLength(1)
  expect(it.lines[0]).toContain("could not be moved")
  // What already had its new name is back.
  expect(readFileSync(path.join(it.folders.lean, "memory.db-wal"), "utf8")).toBe("theirs")
})

test("two programs that adopt a folder at the same time agree on one id", async () => {
  const it = start()
  it.put("memory.db", "old facts")
  const known = path.join(it.folders.data, "lean-folders")
  mkdirSync(known, { recursive: true })
  const file = path.join(it.root, "adopt.ts")
  writeFileSync(
    file,
    `
    import { LeanFolder } from ${JSON.stringify(path.join(import.meta.dir, "folder.ts"))}
    import { DEFAULTS } from ${JSON.stringify(path.join(import.meta.dir, "settings.ts"))}
    const settings = () => ({ ...DEFAULTS, trust: { enabled: false } })
    const folder = LeanFolder.make({ folders: ${JSON.stringify(it.folders)}, settings }, (line) => console.log(line))
    console.log("ready")
    console.log(folder.owned("memory.db", ({ owner }) => owner))
  `,
  )
  // Both have seen that there is no id when they wait at the lock that is held here.
  const holder = LeanSqlite.open(path.join(known, "adopt.lock"))
  holder.exec("BEGIN IMMEDIATE")
  const texts = ["", ""]
  const programs = texts.map((_, index) => {
    const child = Bun.spawn([process.execPath, file], { cwd: import.meta.dir, stdout: "pipe", stderr: "inherit" })
    const read = async () => {
      for await (const chunk of child.stdout) texts[index] += new TextDecoder().decode(chunk)
      return child.exited
    }
    return read()
  })
  const end = Date.now() + 20_000
  while (!texts.every((text) => text.includes("ready")) && Date.now() < end) await Bun.sleep(10)
  await Bun.sleep(300)
  expect(existsSync(path.join(it.folders.lean, "id"))).toBe(false)
  holder.exec("COMMIT")
  holder.close()
  expect(await Promise.all(programs)).toEqual([0, 0])
  const id = readFileSync(path.join(it.folders.lean, "id"), "utf8")
  expect(texts).toEqual([`ready\n${id}\n`, `ready\n${id}\n`])
  expect(readdirSync(known).filter((name) => !name.endsWith(".lock"))).toEqual([id])
  expect(it.moved()).toEqual([])
})

test("a file beside a database that git tracks moves the database aside", () => {
  for (const side of ["-wal", "-journal"]) {
    const it = start()
    it.make().prepare()
    it.put("memory.db", "own facts")
    it.put(`memory.db${side}`, "brought")
    it.git("init", "-q")
    it.git("add", "-f", `.lean/memory.db${side}`)
    it.make().owned("memory.db", ({ file }) => expect(readFileSync(file, "utf8")).toBe(""))
    const moved = readdirSync(it.folders.lean)
      .filter((name) => name.startsWith("memory.db.unknown-"))
      .toSorted()
    expect(moved.map((name) => readFileSync(path.join(it.folders.lean, name), "utf8"))).toEqual([
      "own facts",
      "brought",
    ])
    expect(it.lines).toHaveLength(1)
    expect(it.lines[0]).toContain("was not made by this tool")
    expect(it.lines[0]).toContain(moved[0]!)
  }
})

test("a file beside a database that git does not track, or cannot tell of, stays", () => {
  for (const repository of [
    () => {},
    (it: ReturnType<typeof start>) => it.git("init", "-q"),
    (it: ReturnType<typeof start>) => writeFileSync(path.join(it.folders.project, ".git"), "broken"),
  ]) {
    const it = start()
    it.make().prepare()
    it.put("memory.db", "own facts")
    for (const side of ["-wal", "-journal"]) it.put(`memory.db${side}`, "own")
    repository(it)
    it.make().owned("memory.db", ({ file }) => {
      for (const side of ["-wal", "-journal"]) expect(readFileSync(file + side, "utf8")).toBe("own")
      expect(readFileSync(file, "utf8")).toBe("own facts")
    })
    expect(it.lines).toEqual([])
  }
})
