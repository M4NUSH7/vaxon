import { afterAll, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { CrossSpawnSpawner } from "@vaxon/util/cross-spawn-spawner"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { Effect } from "effect"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { notCleaned } from "../../runtime"
import type { Environment, Fact, Trust } from "../../services"
import { LeanMemoryMark } from "./mark"

const folders: string[] = []
afterAll(async () => {
  for (const folder of folders) await rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})

/** A project with these files, and the commit that holds them unless there is no git. */
async function project(files: Record<string, string>, git = true, inside = "") {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "lean-mark-")))
  folders.push(top)
  const root = path.join(top, inside)
  const write = (name: string, text: string) => Bun.write(path.join(root, name), text)
  for (const [name, text] of Object.entries(files)) await write(name, text)
  const run = (...args: string[]) => {
    const settings = [
      "user.name=test",
      "user.email=test@example.invalid",
      "commit.gpgsign=false",
      "core.autocrlf=false",
    ]
    const ran = Bun.spawnSync(["git", ...settings.flatMap((item) => ["-c", item]), ...args], { cwd: top })
    if (ran.exitCode !== 0) throw new Error(ran.stderr.toString())
    return ran.stdout.toString().trim()
  }
  const commit = () => {
    run("add", "-A")
    run("commit", "-q", "--no-verify", "-m", "files")
    return run("rev-parse", "HEAD")
  }
  if (git) run("init", "-q")
  return { top, root, write, run, commit, first: git ? commit() : "" }
}

let last = 0
const fact = (rest: Partial<Fact> = {}): Fact => ({
  id: `fact_${++last}`,
  category: "fact",
  text: "A fact",
  why: "",
  scope: "project",
  trust: "user",
  session: "ses_1",
  events: ["e1"],
  quote: "a fact",
  files: [],
  tags: [],
  validFrom: 1,
  decisionId: "d",
  createdAt: 1,
  ...rest,
})

interface Options {
  readonly conflicting?: readonly (readonly [string, string])[]
  readonly judged?: boolean
  readonly environment?: (env: Environment) => ReturnType<Parameters<typeof LeanMemoryMark.make>[0]["environment"]>
  readonly spawn?: ChildProcessSpawner["Service"]["spawn"]
}

/** The marks of the facts, and the commands that were started for them. */
async function marks(root: string, facts: readonly Fact[], options: Options = {}) {
  const started: any[] = []
  const marked = await Effect.runPromise(
    Effect.gen(function* () {
      const real = yield* ChildProcessSpawner
      const spawner = {
        ...real,
        spawn: (command: any) => {
          started.push(command)
          return (options.spawn ?? real.spawn)(command)
        },
      } as ChildProcessSpawner["Service"]
      const mark = LeanMemoryMark.make(
        {
          folders: { project: root, lean: path.join(root, ".lean"), data: path.join(root, "data") },
          environment: (_target, env) => (options.environment ? options.environment(env) : Effect.succeed(env)),
        },
        spawner,
      )
      return yield* mark({ facts, conflicting: options.conflicting ?? [] }, options.judged ?? true)
    }).pipe(Effect.provide(LayerNode.compile(CrossSpawnSpawner.node))),
  )
  expect(marked.map(({ id }) => id)).toEqual(facts.map(({ id }) => id))
  return { marks: marked.map((item) => (item.mark === "use" ? "use" : item.reason)), marked, started }
}

test("a fact of the user, a check or a script is used while its files are as in its commit", async () => {
  const { root, first } = await project({ "src/a.ts": "one\n", "src/b.ts": "two\n" })
  const files = ["src/a.ts", "./src/b.ts", path.join("src", "a.ts"), path.join("src", "..", "src", "b.ts")]
  const all = (["user", "check", "script"] as const).map((trust) => fact({ trust, files, commit: first }))
  const { marks: found, marked } = await marks(root, [...all, fact({ files, commit: first.slice(0, 7) })])
  expect(found).toEqual(["use", "use", "use", "use"])
  expect(marked[0]).toEqual({ ...all[0]!, mark: "use" })
  expect((await marks(root, [fact({ files: [path.join(root, "src/a.ts")], commit: first })])).marks).toEqual(["use"])
})

test("a fact without files needs no commit and no git", async () => {
  const { root } = await project({}, false)
  const { marks: found, started } = await marks(root, [fact(), fact({ trust: "script", commit: "1a2b3c4" })])
  expect(found).toEqual(["use", "use"])
  expect(started).toEqual([])
})

test("a changed or missing file is checked again, committed or not, and only for the facts that name it", async () => {
  const { root, first, write, run, commit } = await project({
    "a.ts": "a\n",
    "b.ts": "b\n",
    "c.ts": "c\n",
    "d.ts": "d\n",
  })
  const about = (...files: string[]) => fact({ files, commit: first })
  const facts = [about("a.ts"), about("b.ts"), about("c.ts"), about("d.ts"), about("d.ts", "a.ts")]
  await write("a.ts", "A\n")
  await rm(path.join(root, "b.ts"))
  await write("c.ts", "C\n")
  run("add", "c.ts")
  const expected = ["a file changed since", "a file is gone", "a file changed since", "use", "a file changed since"]
  expect((await marks(root, facts)).marks).toEqual(expected)
  commit()
  expect((await marks(root, facts)).marks).toEqual(expected)
  // Git is told to look away, and the file is read all the same.
  run("update-index", "--assume-unchanged", "d.ts")
  await write("d.ts", "D\n")
  expect((await marks(root, [about("d.ts")])).marks).toEqual(["a file changed since"])
})

test("a file that its commit does not hold is checked again", async () => {
  const { root, first, write, commit } = await project({ "a.ts": "a\n", ".gitignore": "out\n" })
  await write("new.ts", "new\n")
  await write("out", "ignored\n")
  const facts = ["new.ts", "out", "never.ts"].map((name) => fact({ files: ["a.ts", name], commit: first }))
  const missing = "a file is not in its commit"
  expect((await marks(root, facts)).marks).toEqual([missing, missing, missing])
  commit()
  expect((await marks(root, facts)).marks).toEqual([missing, missing, missing])
})

test("a fact of the writer and one in conflict are checked again, without asking git", async () => {
  const { root, first } = await project({ "a.ts": "a\n" })
  const [left, right] = [fact({ files: ["a.ts"], commit: first }), fact()]
  const facts = [fact({ trust: "writer" }), fact({ trust: "writer", files: ["a.ts"], commit: first }), left, right]
  const { marks: found, started } = await marks(root, [...facts, fact()], { conflicting: [[left.id, right.id]] })
  const [guess, against] = ["written by a model", "contradicts another fact"]
  expect(found).toEqual([guess, guess, against, against, "use"])
  expect(started).toEqual([])
  // The other one found no room in the answer.
  expect((await marks(root, [right], { conflicting: [["fact_gone", right.id]] })).marks).toEqual([against])
  expect((await marks(root, [fact({ trust: "admin" as Trust })])).marks).toEqual([guess])
})

test("facts that nobody compared with each other are checked again", async () => {
  const { root } = await project({}, false)
  const unknown = "nobody could tell whether it contradicts another fact"
  expect((await marks(root, [fact(), fact()], { judged: false })).marks).toEqual([unknown, unknown])
  expect((await marks(root, [fact()], { judged: false })).marks).toEqual(["use"])
})

test("files without a commit that is known here are checked again", async () => {
  const { root, run } = await project({ "a.ts": "a\n" })
  run("branch", "topic")
  const of = (commit?: string) => fact({ files: ["a.ts"], ...(commit === undefined ? {} : { commit }) })
  const { marks: found, started } = await marks(root, [of(), of("HEAD"), of("topic"), of("--name-only"), of("")])
  const none = "names files but no commit"
  expect(found).toEqual([none, none, none, none, none])
  expect(started).toEqual([])
  const unknown = "its commit cannot be read here"
  expect((await marks(root, [of("1".repeat(40)), of("abcdef1")])).marks).toEqual([unknown, unknown])
  const bare = await project({ "a.ts": "a\n" }, false)
  expect((await marks(bare.root, [of("1".repeat(40)), fact()])).marks).toEqual([unknown, "use"])
})

test("a name from the store is no option and no pattern", async () => {
  const files = { "--output=x": "a\n", "[ab].ts": "a\n", "a.ts": "a\n", "b.ts": "b\n" }
  const { root, first, write } = await project(files)
  await write("a.ts", "A\n")
  const about = (name: string) => fact({ files: [name], commit: first })
  const names = [
    "--output=x",
    "[ab].ts",
    "a.ts",
    "*.ts",
    ":(top)b.ts",
    ":/b.ts",
    ":!a.ts",
    "$(touch x)",
    "b.ts; touch x",
  ]
  const missing = "a file is not in its commit"
  const { marks: found, started } = await marks(root, names.map(about))
  expect(found).toEqual(["use", "use", "a file changed since", missing, missing, missing, missing, missing, missing])
  expect(existsSync(path.join(root, "x"))).toBe(false)
  expect(started).toHaveLength(1)
  expect(started[0].command).toBe("git")
  expect(started[0].options.shell ?? false).toBe(false)
  expect(started[0].args.slice(started[0].args.indexOf("--") + 1)).toEqual(names)
})

test("a file outside the project is not read, and spoils no other fact", async () => {
  const { top, root, first } = await project({ "a.ts": "a\n" }, true, "app")
  await Bun.write(path.join(top, "secret"), "s\n")
  const about = (...files: string[]) => fact({ files, commit: first })
  const facts = [about("../secret"), about(path.join(top, "secret")), about("."), about("a.ts"), about("..", "a.ts")]
  const outside = "names a file outside this project"
  expect((await marks(root, facts)).marks).toEqual([outside, outside, outside, "use", outside])
})

test("folders and links cannot be compared", async () => {
  const { root, first, commit } = await project({ "src/a.ts": "a\n" })
  const cannot = "a file cannot be compared"
  expect((await marks(root, [fact({ files: ["src"], commit: first })])).marks).toEqual([cannot])
  // Making a link needs extra rights on Windows.
  if (process.platform !== "win32") {
    await symlink("src/a.ts", path.join(root, "link"))
    expect((await marks(root, [fact({ files: ["link"], commit: commit() })])).marks).toEqual([cannot])
  }
  // A folder now stands where the file was.
  const third = await project({ a: "a\n" })
  await rm(path.join(third.root, "a"))
  await mkdir(path.join(third.root, "a"))
  expect((await marks(third.root, [fact({ files: ["a"], commit: third.first })])).marks).toEqual([cannot])
})

test("facts of the same commit share one call", async () => {
  const { root, first, write, commit } = await project({ "a.ts": "a\n", "b.ts": "b\n" })
  await write("a.ts", "A\n")
  const second = commit()
  const about = (name: string, commit: string) => fact({ files: [name], commit })
  const facts = [about("a.ts", first), about("a.ts", second), about("b.ts", first), about("b.ts", second)]
  const { marks: found, started } = await marks(root, facts)
  expect(found).toEqual(["a file changed since", "use", "use", "use"])
  expect(started).toHaveLength(2)
})

test("git gets the cleaned environment and nothing else, and does not start without one", async () => {
  const { root, first } = await project({ "a.ts": "a\n" })
  const about = [fact({ files: ["a.ts"], commit: first })]
  const cleaned = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT }
  const seen = await marks(root, about, { environment: () => Effect.succeed(cleaned) })
  expect(seen.marks).toEqual(["use"])
  expect(seen.started[0].options).toMatchObject({ env: cleaned, extendEnv: false, cwd: root })
  const refused = await marks(root, about, { environment: () => Effect.fail(notCleaned("test")) })
  expect(refused.marks).toEqual(["its commit cannot be read here"])
  expect(refused.started).toEqual([])
  const none = await marks(root, about, { environment: () => Effect.succeed({ PATH: path.join(root, "nowhere") }) })
  expect(none.marks).toEqual(["its commit cannot be read here"])
})

test("no answer in 2 seconds is a check again", async () => {
  const { root, first } = await project({ "a.ts": "a\n" })
  const from = Date.now()
  const about = [fact({ files: ["a.ts"], commit: first }), fact({ files: ["a.ts"], commit: first.slice(0, 9) }), fact()]
  const { marks: found } = await marks(root, about, { spawn: () => Effect.never })
  expect(found).toEqual(["git did not answer in time", "git did not answer in time", "use"])
  expect(Date.now() - from).toBeWithin(1_900, 3_900)
})

test("the line endings that git writes on Windows are no change there", () => {
  const hash = (text: string) => new Bun.CryptoHasher("sha1").update(`blob ${text.length}\0${text}`).digest("hex")
  const check = (now: string, then: string, windows: boolean) =>
    LeanMemoryMark.same(Buffer.from(now), hash(then), windows)
  expect(check("a\nb\n", "a\nb\n", false)).toBe(true)
  expect(check("a\r\nb\r\n", "a\r\nb\r\n", true)).toBe(true)
  expect(check("a\r\nb\r\n", "a\nb\n", true)).toBe(true)
  expect(check("a\r\nb\r\n", "a\nb\n", false)).toBe(false)
  expect(check("a\r\nc\r\n", "a\nb\n", true)).toBe(false)
  expect(check("a\0\r\n", "a\0\n", true)).toBe(false)
  const long = new Bun.CryptoHasher("sha256").update("blob 2\0a\n").digest("hex")
  expect(LeanMemoryMark.same(Buffer.from("a\n"), long, false)).toBe(true)
})
