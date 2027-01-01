import { readFileSync } from "node:fs"

/** Whether a process is gone within three seconds. */
export async function ends(pid: number) {
  for (let tries = 0; runs(pid) && tries < 300; tries++) await Bun.sleep(10)
  return !runs(pid)
}

/** Whether a process still runs. One that ended and that nobody collected yet still has a number, but does not count. */
export function runs(pid: number) {
  try {
    process.kill(pid, 0)
    return process.platform !== "linux" || !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"))
  } catch {
    return false
  }
}
