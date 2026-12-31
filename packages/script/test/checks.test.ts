import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { runLanes, sh, type Check } from "../../../script/checks"

const script = path.join(import.meta.dir, "../../../script/checks.ts")
const run = (name: string, code: string): Check => ({
  name,
  run: (env) => sh([process.execPath, "-e", code], env),
})

test("runs every check after failures and keeps each output", async () => {
  const results = await runLanes(
    [
      [run("first", `console.log("broken one"); process.exit(1)`), run("second", "")],
      [{ name: "throws", run: () => Promise.reject(new Error("broken two")) }],
    ],
    process.env as Record<string, string>,
  )
  expect(results.map((result) => [result.name, result.ok])).toEqual([
    ["first", false],
    ["second", true],
    ["throws", false],
  ])
  expect(results[0]?.output).toContain("broken one")
  expect(results[2]?.output).toContain("broken two")
})

test("writes a result that names the commit", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "checks-"))
  const out = path.join(folder, "result.json")
  const child = Bun.spawnSync([process.execPath, script, "--only=greys"], {
    env: { ...process.env, VAXON_GATE_OUT: out },
  })
  expect(child.exitCode).toBe(0)
  const result = await Bun.file(out).json()
  expect(result.commit).toMatch(/^[0-9a-f]{40}$/)
  expect(result).toMatchObject({ ok: true, checks: [{ name: "greys", ok: true }] })
  await rm(folder, { recursive: true, force: true })
})

test("refuses a name that no check has", () => {
  const child = Bun.spawnSync([process.execPath, script, "--only=nothing"])
  expect(child.exitCode).toBe(2)
})
