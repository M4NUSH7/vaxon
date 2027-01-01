export * as LeanBenchEnds from "./ends.js"

import { dlopen, ptr } from "bun:ffi"
import { readdir, readFile } from "node:fs/promises"

const MARK = "VAXON_BENCH_PROGRAMS"
const windows = process.platform === "win32"

/** A Windows job: what a program in it starts is in it too, and all of it ends with the job or with this process. */
function job() {
  const { symbols } = dlopen("kernel32.dll", {
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
    SetInformationJobObject: { args: ["ptr", "i32", "ptr", "u32"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
    AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
    TerminateJobObject: { args: ["ptr", "u32"], returns: "i32" },
    QueryInformationJobObject: { args: ["ptr", "i32", "ptr", "u32", "ptr"], returns: "i32" },
    CloseHandle: { args: ["ptr"], returns: "i32" },
  })
  const handle = symbols.CreateJobObjectW(null, null)
  if (!handle) throw new Error("Windows gave no job for the programs of the benchmark.")
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
  const limits = new Uint8Array(144)
  new DataView(limits.buffer).setUint32(16, 0x2000, true)
  if (!symbols.SetInformationJobObject(handle, 9, ptr(limits), limits.length))
    throw new Error("Windows did not take the limits of the job for the programs of the benchmark.")
  const state = { ended: false }
  /** How many processes are in the job; JOBOBJECT_BASIC_ACCOUNTING_INFORMATION holds it at byte 40. */
  const active = () => {
    const counts = new Uint8Array(48)
    if (!symbols.QueryInformationJobObject(handle, 1, ptr(counts), counts.length, null)) return -1
    return new DataView(counts.buffer).getUint32(40, true)
  }
  return {
    add(pid: number) {
      // PROCESS_SET_QUOTA and PROCESS_TERMINATE
      const child = symbols.OpenProcess(0x0101, 0, pid)
      if (!child) return false
      const added = symbols.AssignProcessToJobObject(handle, child) !== 0
      symbols.CloseHandle(child)
      return added
    },
    /** Ends all in the job and waits until they are gone, so that their files and ports are free; false when one stays. */
    async end() {
      if (state.ended) return true
      state.ended = true
      symbols.TerminateJobObject(handle, 1)
      for (let tries = 0; active() !== 0 && tries < 250; tries++) await Bun.sleep(20)
      const empty = active() === 0
      symbols.CloseHandle(handle)
      return empty
    },
  }
}

/** Linux keeps the environment a process was started with, so the mark also finds those in a group of their own. */
async function marked(id: string) {
  const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name))
  const found = await Promise.all(
    pids.map(async (pid) => {
      const environment = await readFile(`/proc/${pid}/environ`, "latin1").catch(() => "")
      return environment.split("\0").includes(`${MARK}=${id}`) ? [Number(pid)] : []
    }),
  )
  return found.flat()
}

/** Whether a process on Linux has not ended yet; one that nobody collected has. */
const alive = async (pid: number) => /\) [^ZX] /.test(await readFile(`/proc/${pid}/stat`, "latin1").catch(() => ""))

/** Kills a process, or a group by its negative number; false when it is there and may not be killed. */
function kill(pid: number) {
  try {
    process.kill(pid, "SIGKILL")
    return true
  } catch (error) {
    // macOS also says EPERM for a group whose last processes are not collected yet.
    return process.platform === "darwin" || (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

/** Ends a job; false when the program was too fast to be put in it, so that what it left is not known. */
async function close(child: Bun.Subprocess, all: ReturnType<typeof job>, held: boolean) {
  const empty = await all.end()
  if (held) return empty
  if (child.exitCode !== null || child.signalCode !== null) return false
  const tree = ["taskkill", "/T", "/F", "/PID", String(child.pid)]
  return (await Bun.spawn(tree, { stdout: "ignore", stderr: "ignore" }).exited) === 0
}

/** Ends the process group and, on Linux, every process with the mark; false when one of them stays. */
async function sweep(child: Bun.Subprocess, id: string) {
  if (process.platform !== "linux") return kill(-child.pid)
  const seen = new Set(await marked(id))
  const ended = kill(-child.pid)
  // One that is being ended can still start another, and it loses its mark before its files and ports are free.
  for (let tries = 0; tries < 250; tries++) {
    const left = await marked(id)
    for (const pid of left) {
      seen.add(pid)
      kill(pid)
    }
    if (!left.length && !(await Promise.all([...seen].map(alive))).includes(true)) return ended
    await Bun.sleep(20)
  }
  return false
}

/** Waits for the end of a program, but not for ever; false when it still runs. */
export async function exited(child: Bun.Subprocess, ms: number) {
  const late = Promise.withResolvers<false>()
  const timer = setTimeout(() => late.resolve(false), ms)
  const ended = await Promise.race([child.exited.then(() => true), late.promise])
  clearTimeout(timer)
  return ended
}

/** All that one program of the benchmark starts, to be ended with it. On macOS only what stays in its process group. */
export function group() {
  const id = crypto.randomUUID()
  const all = windows ? job() : undefined
  const leader: { child?: Bun.Subprocess; held: boolean } = { held: false }
  return {
    /** Start the program with these. */
    options: { env: { [MARK]: id }, detached: !windows },
    /** To be called right after the start. */
    add(child: Bun.Subprocess) {
      leader.child = child
      leader.held = all?.add(child.pid) ?? false
    },
    /** Ends the program, if it still runs, and everything it left behind. */
    async end() {
      const child = leader.child
      if (!child) return void (await all?.end())
      const complete = all ? await close(child, all, leader.held) : await sweep(child, id)
      const gone = await exited(child, 5_000)
      if (!complete || !gone) console.error("A program that the benchmark started may still run.")
    },
  }
}
