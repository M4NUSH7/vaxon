import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { compareErrors, uncovered } from "../../../script/typecheck-rest"

const script = path.join(import.meta.dir, "../../../script/record-changes.ts")
const folders: string[] = []
afterEach(() => Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))))

async function repository(files: Record<string, string>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "records-"))
  folders.push(root)
  const write = async (next: Record<string, string>) => {
    for (const [file, text] of Object.entries(next)) await Bun.write(path.join(root, file), text)
  }
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root })
    if (run.exitCode) throw new Error(run.stderr.toString())
  }
  await write(files)
  git("init", "-q", "-b", "main")
  git("add", "-A")
  git("commit", "-q", "-m", "start")
  return { root, write, git }
}

test("files that no type check of a package reads are found", async () => {
  const { root } = await repository({
    "packages/a/package.json": JSON.stringify({ scripts: { typecheck: "bun check -b" } }),
    "packages/a/tsconfig.json": JSON.stringify({ include: ["src"], references: [{ path: "../b" }] }),
    "packages/a/src/a.ts": "",
    "packages/a/test/a.test.ts": "",
    "packages/b/tsconfig.json": JSON.stringify({ include: ["src"] }),
    "packages/b/src/b.ts": "",
    "packages/none/package.json": "{}",
    "packages/none/src/c.tsx": "",
    "script/deep/d.ts": "",
  })
  expect(uncovered(root)).toEqual(["packages/a/test/a.test.ts", "packages/none/src/c.tsx", "script/deep/d.ts"])
})

test("a type error more or less than the record is a difference", () => {
  const recorded = { "a.ts": { TS1: 2 } }
  expect(compareErrors({ "a.ts": { TS1: 2 } }, recorded)).toEqual([])
  expect(compareErrors({ "a.ts": { TS1: 2, TS2: 1 } }, recorded)).toMatchObject([{ code: "TS2", now: 1, before: 0 }])
  expect(compareErrors({}, recorded)).toMatchObject([{ now: 0, before: 2 }])
})

test("a lower count, a new skip and a new exception are named", async () => {
  const skips = (value: object) => JSON.stringify({ win32: value })
  const allowed = [{ rule: "timeout", file: "a.test.ts", at: "a", value: "9" }]
  const { root, write, git } = await repository({
    "script/test-skips.json": skips({ "a.test.ts": 3, "b.test.ts": 2, "gone.test.ts": 1, "same.test.ts": 1 }),
    "script/honesty-allowed.json": JSON.stringify(allowed),
    "script/type-errors.json": JSON.stringify({ "a.ts": { TS1: 1 } }),
  })
  git("checkout", "-q", "-b", "unit")
  await write({
    "script/test-skips.json": skips({ "a.test.ts": 2, "b.test.ts": { tests: 2, skipped: ["x"] }, "same.test.ts": 1 }),
    "script/honesty-allowed.json": JSON.stringify([...allowed, { ...allowed[0], at: "b" }]),
    "script/type-errors.json": JSON.stringify({ "a.ts": { TS1: 2 } }),
  })
  git("commit", "-qam", "less")
  const run = Bun.spawnSync([process.execPath, script, `--root=${root}`])
  expect(run.exitCode).toBe(0)
  expect(run.stdout.toString().trim().split("\n")).toEqual([
    "win32 a.test.ts: 2 tests, main has 3",
    "win32 b.test.ts: newly skipped: x",
    "win32 gone.test.ts: 0 tests, main has 1",
    'new exception: timeout in a.test.ts: "b" (9)',
    "more type errors allowed: a.ts TS1 2",
    "5 lines above need a look",
  ])
})
