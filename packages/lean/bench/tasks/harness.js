import { spawnSync } from "node:child_process"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const limitMs = 10_000

// A module of the project under test, which is the folder the check runs in.
export const load = (path) => import(pathToFileURL(resolve(process.cwd(), path)).href)

export async function check(cases) {
  // The cases run in a second process, because only from outside can an endless loop be ended.
  if (process.argv[2] !== "judged") {
    const judged = spawnSync(process.execPath, [process.argv[1], "judged"], {
      stdio: "inherit",
      timeout: limitMs,
      killSignal: "SIGKILL",
    })
    if (judged.status === null) console.log("fail: the check was stopped, it did not finish in time")
    process.exit(judged.status === 0 ? 0 : 1)
  }
  let finished = false
  // Code under test that ends the process early, or never settles, is not a pass.
  process.on("exit", () => {
    if (finished) return
    console.log("fail: the check did not finish")
    process.exitCode = 1
  })
  let failed = 0
  for (const [name, run] of Object.entries(cases)) {
    try {
      await run()
    } catch (error) {
      failed++
      console.log(`fail: ${name}: ${String(error?.message ?? error).split("\n")[0]}`)
    }
  }
  finished = true
  console.log(`${Object.keys(cases).length - failed} of ${Object.keys(cases).length} passed`)
  process.exit(failed ? 1 : 0)
}
