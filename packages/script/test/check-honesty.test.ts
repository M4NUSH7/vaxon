import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const script = path.join(import.meta.dir, "../../../script/check-honesty.ts")
const folders: string[] = []
afterAll(async () => {
  for (const folder of folders) await rm(folder, { recursive: true, force: true })
})

async function run(files: Record<string, string>, allowed: object[] = []) {
  const root = await mkdtemp(path.join(os.tmpdir(), "honesty-"))
  folders.push(root)
  for (const [file, text] of Object.entries(files)) await Bun.write(path.join(root, file), text)
  await Bun.write(path.join(root, "script/honesty-allowed.json"), JSON.stringify(allowed))
  expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).success).toBe(true)
  const child = Bun.spawnSync([process.execPath, script, `--root=${root}`])
  return { code: child.exitCode, output: child.stderr.toString() + child.stdout.toString() }
}

// The samples are split so that the check does not read this file as a hit.
const flag = (name: string) => `--${name}`
const scripts = (value: string) => JSON.stringify({ scripts: { test: value } }, null, 2)

const samples: [rule: string, file: string, text: string, line: number][] = [
  ["retry-flag", "package.json", scripts(`bun test ${flag("retry")}=3`), 3],
  ["pass-with-no-tests", "package.json", scripts(`bun test ${flag("pass-with-no-tests")}`), 3],
  ["swallow-failure", "package.json", scripts("bun test || true"), 3],
  ["swallow-failure", ".github/workflows/a.yml", "steps:\n  - run: bun test || true\n", 2],
  ["continue-on-error", ".github/workflows/a.yml", "steps:\n  - continue-on-error: true\n", 2],
  ["timeout", "package.json", scripts(`bun test ${flag("timeout")} 90000`), 3],
  ["timeout", "a.test.ts", `test("a", () => {}, 90_000)`, 1],
  ["timeout", "a.test.ts", `const LIMIT = 9 * 1000\nit.live("a", () => run(), LIMIT)`, 2],
  ["timeout", "a.test.ts", `describe("a", () => {}, { timeout: 9000 })`, 1],
  ["timeout", "a.test.ts", `beforeAll(async () => {}, 9000)`, 1],
  ["timeout", "a.test.ts", `const live = (name, body, limit) => it.live(name, body, limit)\nlive("a", run, 9000)`, 2],
  ["timeout", "a.test.ts", `setDefaultTimeout(9000)`, 1],
  ["retry-option", "a.test.ts", `test("a", () => {}, { retry: 2 })`, 1],
  ["retry-option", "a.test.ts", `testEffect(layer).live("a", run, { retry: 2 })`, 1],
  ["only", "a.test.ts", `test.only("a", () => {})`, 1],
  ["only", "a.test.ts", `describe.only.each([1])("a", () => {})`, 1],
  ["only", "a.test.ts", `test["only"]("a", () => {})`, 1],
  ["only", "a.test.ts", `const { only } = test`, 1],
  ["only", "a.test.ts", `const { only: focus } = test`, 1],
  ["only", "a.test.ts", `const focus = test.only`, 1],
  ["failing", "a.test.ts", `test.failing("a", () => {})`, 1],
  ["retry-option", "a.test.ts", `test("a", () => {}, { "retry": 2 })`, 1],
  ["retry-option", "a.test.ts", `const options = { retry: 2 }\ntest("a", () => {}, options)`, 1],
  ["retry-option", "bunfig.toml", `[test]\n"retry" = 3`, 2],
  ["retry-option", "bunfig.toml", `test.retry = 3`, 1],
  ["timeout", "bunfig.toml", `test = { timeout = 90000 }`, 1],
  ["only", "a_test.js", `test.only("a", () => {})`, 1],
  ["early-return", "a.test.ts", `test("a", () => {\n  if (!tool) return\n  expect(1).toBe(1)\n})`, 2],
  ["early-return", "a.test.ts", `it.live("a", () =>\n  Effect.gen(function* () {\n    if (!tool) return\n  }),\n)`, 3],
]

// One project holds every sample, each in its own folder, so the check starts once for all of them.
const placed = samples.map(([rule, file, text, line], index) => {
  const at = file.startsWith(".github/") ? `.github/workflows/s${index}.yml` : `s${index}/${file}`
  return [rule, at, text, line] as const
})
let all: Awaited<ReturnType<typeof run>>
beforeAll(async () => {
  all = await run(Object.fromEntries(placed.map(([, file, text]) => [file, text])))
})

describe("check-honesty", () => {
  test.each(placed)("refuses %s in %s: %s", (rule, file, _text, line) => {
    expect(all.output).toContain(`${file}:${line} ${rule}: `)
    expect(all.output).toContain("Fix: ")
    expect(all.code).toBe(1)
  })

  test("accepts data and helpers that only look like a hit", async () => {
    const result = await run({
      "a.test.ts": [
        `const { only } = provider`,
        `const row = { retry: true, timeout: 5 }`,
        `ai.request({ model, timeout: 1000 })`,
        `test("a", () => {\n  server.on("x", (message) => {\n    if (!message) return\n  })\n  expect(value || true).toBe(true)\n})`,
        `test("b", () => {\n  expect(result.ok).toBe(true)\n  if (!result.ok) return\n})`,
      ].join("\n"),
    })
    expect(result.output).toContain("0 hits")
    expect(result.code).toBe(0)
  })

  const recorded = { rule: "timeout", file: "a.test.ts", at: "a", value: "9000", reason: "slow start" }

  test("accepts a recorded hit wherever its line moves", async () => {
    const result = await run({ "a.test.ts": `\n\ntest("a", () => {}, 9000)` }, [recorded])
    expect(result.code).toBe(0)
  })

  test("refuses a wider limit than the recorded one", async () => {
    const result = await run({ "a.test.ts": `test("a", () => {}, 10000)` }, [recorded])
    expect(result.output).toContain(`a.test.ts:1 timeout: "a" (10000)`)
    expect(result.code).toBe(1)
  })

  test("refuses an entry whose hit is gone", async () => {
    const result = await run({ "a.test.ts": `test("a", () => {})` }, [recorded])
    expect(result.output).toContain("delete this entry")
    expect(result.code).toBe(1)
  })

  test("refuses an entry without a reason and one entry for two hits", async () => {
    const twice = `test("a", () => {}, 9000)\ntest("a", () => {}, 9000)`
    const result = await run({ "a.test.ts": twice }, [{ ...recorded, reason: " " }])
    expect(result.output).toContain("has no reason")
    expect(result.output).toContain("a.test.ts:")
    expect(result.output).toContain("2 problems")
  })
})
