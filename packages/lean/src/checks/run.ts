export * as ChecksRun from "./run.js"

import { Effect, Option, Stream } from "effect"
import { ChildProcess } from "effect/process"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import type { Environment } from "../services.js"

export interface Command {
  readonly command: string
  readonly cwd: string
  /** The whole environment of the command. */
  readonly env: Environment
  readonly limitMs: number
}

export interface Ran {
  readonly state: "passed" | "failed" | "timeout"
  readonly exit?: number
  readonly tookMs: number
  /** The end of standard output and error together. */
  readonly output: string
}

/** How much of the output is kept. */
const KEPT = 32_000

/** Runs one check in the system shell. At the time limit its whole process tree is stopped. */
export const run = Effect.fn("LeanChecks.run")(function* (
  spawner: ChildProcessSpawner["Service"],
  command: Command,
) {
  const started = Date.now()
  const seen = { text: "" }
  const exit = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command.command, {
          cwd: command.cwd,
          env: command.env,
          extendEnv: false,
          shell: true,
          stdin: "ignore",
          forceKillAfter: "3 seconds",
        }),
      )
      const [, code] = yield* Effect.all(
        [
          handle.all.pipe(
            Stream.decodeText(),
            Stream.runForEach((chunk) => Effect.sync(() => (seen.text = (seen.text + chunk).slice(-KEPT)))),
          ),
          handle.exitCode,
        ],
        { concurrency: 2 },
      )
      return Number(code)
    }),
  ).pipe(
    Effect.timeoutOption(command.limitMs),
    // A command that could not be started or was killed by a signal has failed.
    Effect.catch((error) =>
      Effect.sync(() => {
        seen.text = `${seen.text}\n${error.message}`
        return Option.some<number | undefined>(undefined)
      }),
    ),
  )
  const code = Option.getOrUndefined(exit)
  return {
    state: Option.isNone(exit) ? "timeout" : code === 0 ? "passed" : "failed",
    ...(code === undefined ? {} : { exit: code }),
    tookMs: Date.now() - started,
    output: seen.text,
  } satisfies Ran
})
