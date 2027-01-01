export * as LeanBenchTool from "./tool.js"

import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Option } from "effect"
import { decode } from "../../src/lines.js"
import { TestBlock } from "../../src/testing/block.js"
import { LeanBenchRecords } from "./records.js"

const cli = path.join(import.meta.dir, "../../../cli")

/** Where a run notes its decision calls. */
export const calls = (home: string) => path.join(home, "decision-calls.jsonl")

/** The log of a run that broke; it fails on a line it cannot read, since a cut line may hold a price. */
export async function log(project: string) {
  const files = await LeanBenchRecords.texts(project)
  const lines = files.flatMap((text) => text.split("\n")).filter(Boolean)
  if (lines.some((text) => Option.isNone(decode(text)))) throw new Error("A line of the log cannot be read.")
  return LeanBenchRecords.last(files)
}

/** A new folder for one run, with no agent settings above it: the tool climbs through every parent. */
export async function folder() {
  const outside = process.platform === "win32" ? path.join(process.env.SystemDrive ?? "C:", "/vaxon-bench") : "/tmp"
  const chosen = [os.tmpdir(), outside].find((candidate) => !settingsAbove(candidate))
  if (!chosen) throw new Error("No folder for the runs: every candidate has .agents, .claude or .vaxon above it.")
  await mkdir(chosen, { recursive: true })
  return realpath(await mkdtemp(path.join(chosen, "vaxon-bench-")))
}

function settingsAbove(candidate: string): boolean {
  if ([".agents", ".claude", ".vaxon"].some((name) => existsSync(path.join(candidate, name)))) return true
  return path.dirname(candidate) !== candidate && settingsAbove(path.dirname(candidate))
}

/** Own settings, data and cache folders, and nothing of the caller's environment but what a process needs. */
export function environment(home: string): Record<string, string | undefined> {
  const kept = ["PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "LANG"]
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => kept.includes(name.toUpperCase()))),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(os.tmpdir(), "vaxon-test-transpiler-cache"),
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData/Roaming"),
    LOCALAPPDATA: path.join(home, "AppData/Local"),
    TMPDIR: path.join(home, "tmp"),
    TEMP: path.join(home, "tmp"),
    TMP: path.join(home, "tmp"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local/share"),
    XDG_STATE_HOME: path.join(home, ".local/state"),
    VAXON_DISABLE_MODELS_FETCH: "true",
    VAXON_DISABLE_AUTOUPDATE: "true",
  }
}

/** The same with the runtime the benchmark runs on first on the PATH, so that a check can call it. */
export function withRuntime(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const [name, value] = Object.entries(env).find(([name]) => name.toUpperCase() === "PATH") ?? ["PATH"]
  return { ...env, [name]: [path.dirname(process.execPath), value].join(path.delimiter) }
}

/** Ends a process with everything it started. */
export async function kill(child: Bun.Subprocess) {
  if (process.platform === "win32") {
    // A child that a signal ended never has an exit code.
    if (child.exitCode !== null || child.signalCode !== null) return
    await Bun.spawn(["taskkill", "/T", "/F", "/PID", String(child.pid)], { stdout: "ignore", stderr: "ignore" }).exited
  } else {
    // Elsewhere the child leads its own process group, which can outlive it.
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch (error) {
      // Nobody is left in the group; macOS says EPERM while the last ones are not collected yet.
      if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
    }
  }
  await child.exited
}

export interface Options {
  readonly home: string
  readonly project: string
  readonly env?: Readonly<Record<string, string>>
  /** Refuses every address outside this PC; off only when a paid provider has to be reached. */
  readonly offline: boolean
}

/** Starts the tool of this repository as a server for one run. */
export async function start(options: Options) {
  await mkdir(path.join(options.home, "tmp"), { recursive: true })
  const password = randomBytes(32).toString("base64url")
  const block = options.offline ? await TestBlock.start(options.home) : undefined
  const child = Bun.spawn(
    [
      process.execPath,
      // Bun would resolve the package's own preload from the project and download it.
      "--no-install",
      ...(block?.args ?? []),
      `--preload=${Bun.resolveSync("@opentui/solid/preload", cli)}`,
      `--preload=${path.join(import.meta.dir, "tap.ts")}`,
      "run",
      path.join(cli, "src/index.ts"),
      "serve",
      "--stdio",
      "--port",
      "0",
    ],
    {
      cwd: options.project,
      env: {
        ...withRuntime(environment(options.home)),
        ...block?.env,
        ...options.env,
        VAXON_BENCH_CALLS: calls(options.home),
        VAXON_PASSWORD: password,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: process.platform !== "win32",
    },
  )
  const seen = { text: "" }
  const address = Promise.withResolvers<string | undefined>()
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    for await (const chunk of stream) {
      seen.text += decoder.decode(chunk, { stream: true })
      const found = seen.text.match(/^\{"url":"([^"]+)"\}/m)?.[1]
      if (found) address.resolve(found)
    }
  }
  void collect(child.stdout)
  void collect(child.stderr)
  void child.exited.then(() => address.resolve(undefined))
  const stop = async () => {
    await child.stdin.end()
    const late = setTimeout(() => void kill(child), 10_000)
    await child.exited
    clearTimeout(late)
    await kill(child)
    block?.stop()
  }
  const waiting = setTimeout(() => address.resolve(undefined), 60_000)
  const url = await address.promise
  clearTimeout(waiting)
  if (!url) {
    await kill(child)
    block?.stop()
    throw new Error(`The tool did not start:\n${seen.text}`)
  }
  const api = async (method: string, route: string, body?: unknown, signal?: AbortSignal) => {
    const response = await fetch(new URL(route, url), {
      method,
      signal,
      // A turn may take longer than the request limit of fetch; the run has its own.
      timeout: false,
      headers: {
        authorization: `Basic ${btoa(`vaxon:${password}`)}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    } as RequestInit)
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text}`)
    return text ? JSON.parse(text) : undefined
  }
  return { api, stop }
}
