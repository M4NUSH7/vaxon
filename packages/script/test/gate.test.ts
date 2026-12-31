import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { cp, mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const gate = path.join(import.meta.dir, "../../../script/gate.ts")
const folders: string[] = []
afterEach(() => Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))))

const checksOk = { ok: true, checks: [{ name: "types", ok: true }] }
const testsOk = { ok: true, tests: 3, files: 1, filesFound: 1, skipped: 1, failed: 0, failures: [], problems: [] }

// A child that writes this result for the current commit and ends with this code.
const child = (result: object | undefined, code = 0) => `
const commit = Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim()
const result = ${JSON.stringify(result) ?? "undefined"}
if (result) await Bun.write(process.env.VAXON_GATE_OUT, JSON.stringify({ commit, ...result }))
process.exit(${code})`

// A small repository around the real gate, with stand-ins for the scripts it starts.
async function repository(files: Record<string, string> = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "gate-"))
  folders.push(root)
  await cp(gate, path.join(root, "script/gate.ts"))
  const all = {
    ".gitignore": ".scratch\n",
    "package.json": JSON.stringify({ packageManager: `bun@${Bun.version}` }),
    "script/tools.ts": `export const cachedRipgrep = () => undefined\nexport const findRipgrep = () => "rg"`,
    "script/checks.ts": child(checksOk),
    "script/test-all.ts": child(testsOk),
    "script/record-changes.ts": `console.log("a.test.ts: 2 tests, main has 3")`,
    "packages/cli/script/build.ts": "",
    "packages/cli/script/service-smoke.ts": "",
    ...files,
  }
  for (const [file, text] of Object.entries(all)) await Bun.write(path.join(root, file), text)
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root })
    if (run.exitCode) throw new Error(run.stderr.toString())
    return run.stdout.toString().trim()
  }
  git("init", "-q")
  git("add", "-A")
  git("commit", "-q", "-m", "start")
  const record = path.join(root, ".scratch/gate", `${git("rev-parse", "HEAD")}.${process.platform}.json`)
  return {
    root,
    record,
    git,
    run: async (args: string[] = [], extra: Record<string, string> = {}) => {
      const run = Bun.spawn([process.execPath, "script/gate.ts", ...args], {
        cwd: root,
        env: { ...process.env, CI: "true", ...extra },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()])
      return { code: await run.exited, output: out + err }
    },
    result: async () => (existsSync(record) ? JSON.parse(await readFile(record, "utf8")) : undefined),
  }
}

test("a green run leaves a record of the commit with its counts", async () => {
  const repo = await repository()
  expect(await repo.run(["--build"])).toMatchObject({ code: 0 })
  expect(await repo.result()).toMatchObject({ ok: true, clean: true, tests: 3, skipped: 1, build: true })
})

test.each([
  [
    "a red check",
    { "script/checks.ts": child({ ok: false, checks: [{ name: "types", ok: false }] }, 1) },
    "checks: types",
  ],
  [
    "a red test",
    {
      "script/test-all.ts": child({ ...testsOk, ok: false, failures: [{ file: "a.test.ts", line: 7, name: "x" }] }, 1),
    },
    "tests: a.test.ts:7 x",
  ],
  [
    "a child that ends without a result",
    { "script/checks.ts": child(undefined) },
    "checks: ended with exit code 0 and no result",
  ],
  [
    "a result of another commit",
    { "script/test-all.ts": child({ ...testsOk, commit: "0000" }) },
    "tests: the result is for commit 0000",
  ],
  [
    "a result that is not ok from a child that exits 0",
    { "script/checks.ts": child({ ...checksOk, ok: false }) },
    "checks: the result is not ok",
  ],
  ["an exit code against a good result", { "script/test-all.ts": child(testsOk, 3) }, "tests: exit code 3"],
  ["a run without tests", { "script/test-all.ts": child({ ...testsOk, tests: 0 }) }, "tests: none ran"],
  [
    "a file that did not run",
    { "script/test-all.ts": child({ ...testsOk, filesFound: 2 }) },
    "tests: 1 of 2 files ran",
  ],
  [
    "a child that changes the tree",
    { "script/checks.ts": `await Bun.write("new.txt", "")\n${child(checksOk)}` },
    "new.txt",
  ],
  [
    "a tool that does not compile",
    { "packages/cli/script/build.ts": "process.exit(1)" },
    "build: the tool does not compile",
  ],
  [
    "a compiled tool that does not start",
    { "packages/cli/script/service-smoke.ts": "process.exit(1)" },
    "does not start",
  ],
])("%s is red and leaves no proof", async (_, files, message) => {
  const repo = await repository(files)
  const run = await repo.run(["--build"])
  expect(run.output).toContain(message)
  expect(run.code).toBe(1)
  expect(await repo.result()).toMatchObject({ ok: false })
})

test("both red parts are printed in one run", async () => {
  const red = { "script/checks.ts": child(undefined, 1), "script/test-all.ts": child(undefined, 1) }
  const { output } = await (await repository(red)).run()
  expect(output).toContain("checks: ended with exit code 1")
  expect(output).toContain("tests: ended with exit code 1")
})

test("a tree with uncommitted work is refused and removes the older record", async () => {
  const repo = await repository()
  await repo.run()
  expect(await repo.result()).toMatchObject({ ok: true })
  await Bun.write(path.join(repo.root, "extra.ts"), "")
  const run = await repo.run()
  expect(run.code).toBe(2)
  expect(run.output).toContain("not committed: ?? extra.ts")
  expect(await repo.result()).toBeUndefined()
})

test.each(["--skip-worktree", "--assume-unchanged"])("a change hidden with %s is refused", async (mark) => {
  const repo = await repository({ "packages/a/test/a.test.ts": "broken" })
  await Bun.write(path.join(repo.root, "packages/a/test/a.test.ts"), "repaired")
  repo.git("update-index", mark, "packages/a/test/a.test.ts")
  expect(repo.git("status", "--porcelain")).toBe("")
  const run = await repo.run()
  expect(run.output).toContain("packages/a/test/a.test.ts")
  expect(run.code).toBe(2)
})

test("a file that git ignores is refused, and what a build leaves behind is not", async () => {
  const repo = await repository({
    ".gitignore": ".scratch\ntmp\ndist\nnode_modules\n",
    "packages/a/package.json": "{}",
  })
  await Bun.write(path.join(repo.root, "packages/a/dist/index.js"), "")
  await Bun.write(path.join(repo.root, "packages/a/node_modules/x/index.js"), "")
  expect(await repo.run()).toMatchObject({ code: 0 })
  await Bun.write(path.join(repo.root, "packages/a/test/tmp/helper.js"), "")
  const run = await repo.run()
  expect(run.output).toContain("ignored by git, so the commit does not hold it: packages/a/test/")
  expect(run.code).toBe(2)
})

test("options for Bun in the caller's environment do not reach the checks", async () => {
  const strict = `if (process.env.BUN_OPTIONS || process.env.BUN_CONFIG_X) process.exit(9)\n${child(testsOk)}`
  const repo = await repository({ "script/test-all.ts": strict })
  expect(await repo.run([], { BUN_OPTIONS: "--smol", BUN_CONFIG_X: "1" })).toMatchObject({ code: 0 })
})

test("records that ask less than main are printed", async () => {
  expect((await (await repository()).run()).output).toContain("a.test.ts: 2 tests, main has 3")
  const broken = await (await repository({ "script/record-changes.ts": "process.exit(1)" })).run()
  expect(broken.code).toBe(1)
})

test("another Bun version or a missing ripgrep stops before any check", async () => {
  const repo = await repository({
    "package.json": JSON.stringify({ packageManager: "bun@0.0.1" }),
    "script/tools.ts": `export const cachedRipgrep = () => undefined\nexport const findRipgrep = () => { throw new Error("no rg") }`,
  })
  const run = await repo.run()
  expect(run.code).toBe(2)
  expect(run.output).toContain("package.json pins bun@0.0.1")
  expect(run.output).toContain("no rg")
  expect(run.output).not.toContain("checks |")
})

test("one part alone writes no record", async () => {
  const repo = await repository()
  expect(await repo.run(["--only=checks"])).toMatchObject({ code: 0 })
  expect(await repo.result()).toBeUndefined()
})
