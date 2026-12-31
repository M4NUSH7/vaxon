export * as LeanTerminal from "./lean-terminal.js"

import type { LeanRuntime } from "@vaxon/lean/runtime"
import { notCleaned } from "@vaxon/lean/runtime"
import type { Environment } from "@vaxon/lean/services"
import { Effect } from "effect"
import { execFile } from "node:child_process"
import path from "node:path"
import { promisify } from "node:util"
import { ConfigHost } from "#config-host"

const KEYS = ["HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", "HKCU\\Environment"]

/** The variables in the answer of `reg.exe query`. */
export const parseStored = (output: string): Environment =>
  Object.fromEntries(
    Array.from(output.matchAll(/^ {4}(\S.*?) {4}REG_\w+(?: {4}(.*?))?\r?$/gm), (match) => [match[1]!, match[2] ?? ""]),
  )

// Windows adds the stored variables of the machine and the user to every terminal, also those this process never had.
const stored = Effect.tryPromise({
  try: async () => {
    if (process.platform !== "win32") return {}
    const program = path.win32.join(ConfigHost.windowsDirectory(), "System32", "reg.exe")
    const read = (key: string) => promisify(execFile)(program, ["query", key], { windowsHide: true, timeout: 10_000 })
    return Object.assign({}, ...(await Promise.all(KEYS.map(read))).map((result) => parseStored(result.stdout)))
  },
  catch: () => notCleaned("the variables that Windows adds to a terminal could not be read"),
}) as Effect.Effect<Environment, ReturnType<typeof notCleaned>>

// [SOT:seam:terminal-environment] what a terminal is given, so that nothing its library adds by itself brings a key back
export const environment = Effect.fn("LeanTerminal.environment")(function* (
  lean: Pick<LeanRuntime.Runtime, "removing" | "environment">,
  /** What the terminal is asked to start with. */
  given: Readonly<Record<string, string>>,
  /** What its library passes on besides that; missing when nobody can tell. */
  passedOn: Environment | undefined,
) {
  if (!(yield* lean.removing)) return given
  if (!passedOn)
    return yield* Effect.fail(
      notCleaned(
        "the terminal helper was taken over from an earlier server, and what it passes on is unknown. Restart the service to start terminals again",
      ),
    )
  const all: Environment = { ...(yield* stored), ...passedOn, ...given }
  const cleaned = yield* lean.environment("terminal", all)
  return Object.fromEntries([
    ...Object.entries(cleaned).filter(([name, value]) => name in given || value !== all[name]),
    // The library cannot leave a variable out, so a removed one is emptied.
    ...Object.keys(all).flatMap((name) => (cleaned[name] === undefined ? [[name, ""]] : [])),
  ]) as Record<string, string>
})
