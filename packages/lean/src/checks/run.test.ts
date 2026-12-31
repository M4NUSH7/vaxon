import { afterAll, expect, test } from "bun:test"
import { CrossSpawnSpawner } from "@vaxon/util/cross-spawn-spawner"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { Effect } from "effect"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ChecksRun } from "./run"

const folder = await mkdtemp(path.join(os.tmpdir(), "vaxon-checks-"))
afterAll(() => rm(folder, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }))

const run = async (script: string, limitMs: number) => {
  await Bun.write(path.join(folder, "script.js"), script)
  return Effect.runPromise(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner
      return yield* ChecksRun.run(spawner, {
        command: `"${process.execPath}" script.js`,
        cwd: folder,
        env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ONLY: "this" },
        limitMs,
      })
    }).pipe(Effect.provide(LayerNode.compile(CrossSpawnSpawner.node))),
  )
}

test("gives the exit code and both outputs, with no other variables than the given ones", async () => {
  expect(await run("console.log(process.env.ONLY, process.env.HOME); console.error('err'); process.exit(3)", 20_000))
    .toMatchObject({ state: "failed", exit: 3, output: expect.stringContaining("this undefined") })
  expect(await run("console.log('fine')", 20_000)).toMatchObject({ state: "passed", exit: 0 })
})

test("a command over its time limit is a timeout, and what it started is stopped too", async () => {
  const script = `
    const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" })
    require("node:fs").writeFileSync("child.pid", String(child.pid))
    setInterval(() => {}, 1000)
  `
  expect(await run(script, 10_000)).toMatchObject({ state: "timeout" })
  const child = Number(await readFile(path.join(folder, "child.pid"), "utf8"))
  const alive = () => {
    try {
      process.kill(child, 0)
      return true
    } catch {
      return false
    }
  }
  while (alive()) await Bun.sleep(50)
  expect(alive()).toBe(false)
})
