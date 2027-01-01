import { afterEach, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { LeanBenchEnds } from "./ends"

const started: number[] = []
afterEach(() => {
  for (const pid of started.splice(0)) if (runs(pid)) process.kill(pid, "SIGKILL")
})

function runs(pid: number) {
  try {
    process.kill(pid, 0)
    // An ended process that nobody collected yet still has a number.
    return process.platform !== "linux" || !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"))
  } catch {
    return false
  }
}
async function ends(pid: number) {
  for (let tries = 0; runs(pid) && tries < 300; tries++) await Bun.sleep(10)
  return !runs(pid)
}

const WAIT = "setInterval(() => {}, 1000)"
/** Starts a program away from its own process group, tells its number, and then ends as `end` says. */
const leaving = (end: string) => `
  const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(WAIT)}], { detached: true, stdio: "ignore" })
  child.unref()
  require("node:fs").writeSync(1, child.pid + "\\n")
  ${end}
`
async function start(programs: ReturnType<typeof LeanBenchEnds.group> | undefined, end: string) {
  const child = Bun.spawn([process.execPath, "-e", leaving(end)], {
    env: { ...process.env, ...programs?.options.env },
    detached: programs?.options.detached,
    stdout: "pipe",
    stderr: "ignore",
  })
  programs?.add(child)
  started.push(child.pid)
  const { value } = await child.stdout.getReader().read()
  const left = Number(new TextDecoder().decode(value))
  started.push(left)
  return { child, left }
}

// macOS shows no environment of other processes, so there only the process group ends.
const other = test.skipIf(process.platform === "darwin")
for (const [name, end] of [
  ["ended well", "process.exit(0)"],
  ["failed", "process.exit(1)"],
  ["was ended by a signal", 'process.kill(process.pid, "SIGKILL")'],
] as const)
  other(`what a program started in a process group of its own ends with it when it ${name}`, async () => {
    const programs = LeanBenchEnds.group()
    const { child, left } = await start(programs, end)
    await child.exited
    expect(runs(left)).toBe(true)
    await programs.end()
    expect(await ends(left)).toBe(true)
  })

other("a program that still runs ends with all it started, and a program of somebody else goes on", async () => {
  const programs = LeanBenchEnds.group()
  const mine = await start(programs, WAIT)
  const theirs = await start(undefined, WAIT)
  await programs.end()
  await mine.child.exited
  expect(await ends(mine.left)).toBe(true)
  expect([runs(theirs.child.pid), runs(theirs.left)]).toEqual([true, true])
  // A second time there is nothing left to end.
  await programs.end()
})
