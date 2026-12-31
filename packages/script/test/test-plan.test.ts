import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  cleanEnvironment,
  estimator,
  findPackages,
  folders,
  missingTests,
  parseReport,
  pathOf,
  plan,
  shard,
  strayTests,
  summarize,
} from "../../../script/test-plan"
import { findRipgrep } from "../../../script/tools"
import { resolveRipgrep } from "../../cli/script/ripgrep"

const root = join(import.meta.dir, "../../..")
const temporary: string[] = []
afterEach(() => temporary.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })))
function project(files: Record<string, string>) {
  const folder = mkdtempSync(join(tmpdir(), "plan-"))
  temporary.push(folder)
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, file)), { recursive: true })
    writeFileSync(join(folder, file), text)
  }
  return folder
}

describe("finding tests", () => {
  test("a package with a test file and no test script is found and marked", () => {
    const folder = project({
      "packages/new/package.json": "{}",
      "packages/new/src/deep/a.test.tsx": "",
      "packages/new/b_spec.js": "",
      "packages/new/node_modules/x/c.test.ts": "",
      "packages/new/helper.ts": "",
      "packages/empty/package.json": "{}",
    })
    expect(findPackages(folder)).toEqual([{ name: "new", script: false, files: ["b_spec.js", "src/deep/a.test.tsx"] }])
  })

  test("a test file that no package run would start is named", () => {
    const folder = project({
      ".gitignore": "node_modules",
      "packages/a/a.test.ts": "",
      "packages/a/test/.x/b.test.ts": "",
      "packages/a/dist/c.test.ts": "",
      "packages/a/node_modules/d.test.ts": "",
      "script/e.test.ts": "",
    })
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: folder }).success).toBe(true)
    expect(strayTests(folder, findPackages(folder)).sort()).toEqual([
      "packages/a/dist/c.test.ts",
      "packages/a/test/.x/b.test.ts",
      "script/e.test.ts",
    ])
  })
})

describe("dividing the files of this repository", () => {
  const packages = findPackages(root)
  const every = packages.flatMap((item) => item.files.map((file) => pathOf(item.name, file))).sort()
  const cost = estimator(packages, { "packages/core/test/tool-shell.test.ts": 104 })

  for (let count = 1; count <= 12; count++)
    test(`${count} shards run every file once`, () => {
      const files = Array.from({ length: count }, (_, index) => shard(packages, cost, index + 1, count)).flatMap(
        (mine) =>
          plan(packages, mine, cost, (name, file) => name === "ai" || file.includes("recorded")).flatMap((part) =>
            part.files.map((file) => pathOf(part.package, file)),
          ),
      )
      expect(files.sort()).toEqual(every)
    })

  test("the two files that start git many times at once never run beside each other", () => {
    const together = ["test/snapshot.test.ts", "test/vcs.test.ts"]
    // Both cost much here, so a plan that only looks at the times puts them apart.
    const heavy = estimator(packages, Object.fromEntries(together.map((file) => [pathOf("core", file), 60])))
    for (let count = 1; count <= 4; count++) {
      const parts = Array.from({ length: count }, (_, index) => shard(packages, heavy, index + 1, count)).flatMap(
        (mine) => plan(packages, mine, heavy, () => false),
      )
      const holding = parts.filter(
        (part) => part.package === "core" && together.some((file) => part.files.includes(file)),
      )
      expect(holding).toHaveLength(1)
      expect(holding[0]!.files).toEqual(expect.arrayContaining(together))
      expect(parts.flatMap((part) => part.files.map((file) => pathOf(part.package, file))).sort()).toEqual(every)
    }
  })

  test("files that replay recordings get a process with CI set, and no other file does", () => {
    const parts = plan(packages, packages, cost, (_, file) => file === "test/session-runner-recorded.test.ts")
    expect(parts.filter((part) => part.ci).map((part) => part.files)).toEqual([
      ["test/session-runner-recorded.test.ts"],
    ])
  })

  test("a file without a time counts as the median of its package", () => {
    const some = [{ name: "a", script: true, files: ["1", "2", "3", "4"] }]
    const estimate = estimator(some, {
      "packages/a/1": 1,
      "packages/a/2": 5,
      "packages/a/3": 90,
      "packages/b/1": 0,
      "packages/b/2": 0,
    })
    expect(estimate("a", "4")).toBe(5)
  })
})

describe("the environment of a test process", () => {
  test("credentials, folders and switches of the parent are gone", () => {
    const secret = ["ANTHROPIC_API_KEY", "GH_TOKEN", "MY_SERVICE_PASSWORD", "DEPLOY_KEY", "AWS_PROFILE"]
    const settings = [
      "VAXON_CONFIG_DIR",
      "VAXON_TEST_HOME",
      "XDG_DATA_HOME",
      "CI",
      "RECORD",
      "PATH",
      "BUN_OPTIONS",
      "NODE_OPTIONS",
    ]
    const parent = Object.fromEntries([...secret, ...settings, "SystemRoot", "LANG"].map((name) => [name, "fake"]))
    expect(Object.keys(cleanEnvironment(parent)).sort()).toEqual(["LANG", "SystemRoot"])
  })

  test("every folder is inside the home of the process", () => {
    const home = join(tmpdir(), "one")
    for (const folder of Object.values(folders(home))) expect(folder.startsWith(home)).toBe(true)
  })
})

describe("reading results", () => {
  const xml = `<testsuites name="bun test">
  <testsuite name="test\\a.test.ts" file="test\\a.test.ts" tests="3" time="1.5" hostname="">
    <testsuite name="d &lt;1&gt;" file="test\\a.test.ts" line="2" tests="3" time="0" hostname="">
      <testcase name="bad" classname="d &lt;1&gt;" time="0.1" file="test\\a.test.ts" line="3" assertions="1">
        <failure type="AssertionError" message="no">Error: 1 &lt; 2&#10;      at test/a.test.ts:14:15&#10;</failure>
      </testcase>
      <testcase name="off" classname="d &lt;1&gt;" time="0" file="test\\a.test.ts" line="6" assertions="0">
        <skipped />
      </testcase>
      <testcase name="good" classname="d &lt;1&gt;" time="0" file="test\\a.test.ts" line="8" assertions="1" />
    </testsuite>
  </testsuite>
</testsuites>`

  test("a failure points at the line of the assertion", () => {
    const report = parseReport(xml)
    expect(report.cases).toEqual([
      { file: "test/a.test.ts", name: "d <1> > bad", line: 14, skipped: false, failure: "Error: 1 < 2" },
      { file: "test/a.test.ts", name: "d <1> > off", line: 6, skipped: true },
      { file: "test/a.test.ts", name: "d <1> > good", line: 8, skipped: false },
    ])
    expect(report.seconds.get("test/a.test.ts")).toBe(1.5)
    expect(summarize(report.cases)).toEqual({ "test/a.test.ts": { tests: 3, skipped: ["d <1> > off"] } })
  })

  test("a new skip shows even when another one went away", () => {
    const record = { "a.test.ts": { tests: 3, skipped: ["old"] } }
    expect(missingTests({ "a.test.ts": { tests: 3, skipped: ["old"] } }, record)).toEqual([])
    expect(missingTests({ "a.test.ts": 4 }, record)).toEqual([])
    expect(missingTests({ "a.test.ts": { tests: 3, skipped: ["new"] } }, record)).toEqual([
      "a.test.ts: skipped and not in the record: new",
    ])
    expect(missingTests({ "a.test.ts": { tests: 4, skipped: ["old", "old"] } }, record)).toHaveLength(1)
    expect(missingTests({ "a.test.ts": 2 }, record)).toEqual(["a.test.ts: 2 tests, the record has 3"])
    expect(missingTests({ "b.test.ts": 1 }, record)).toEqual(["b.test.ts: 1 tests and not in the record"])
    expect(missingTests({ "b.test.ts": { tests: 1, skipped: ["x"] } }, record)).toHaveLength(2)
  })
})

describe("ripgrep", () => {
  test("a missing or different version stops with the command that repairs it", () => {
    expect(() => findRipgrep([])).toThrow("bun script/tools.ts --install")
    expect(() => findRipgrep([process.execPath])).toThrow(process.execPath)
  })

  test("a download with a wrong hash is refused", async () => {
    const original = globalThis.fetch
    globalThis.fetch = Object.assign(async () => new Response("not ripgrep"), { preconnect: original.preconnect })
    try {
      // A platform that no test machine is, so no earlier copy answers.
      await expect(resolveRipgrep({ os: "win32", arch: "ia32" })).rejects.toThrow("Checksum mismatch")
    } finally {
      globalThis.fetch = original
    }
  })
})
