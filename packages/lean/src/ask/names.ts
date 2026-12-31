export * as LeanAskNames from "./names.js"

import { Effect, Option, Stream } from "effect"
import { ChildProcess } from "effect/process"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import type { Lean } from "../lean.js"

const LIMIT = "10 seconds"

/** The project's files without ignored ones, relative to its folder; nothing when git cannot tell. */
export const list = (
  lean: Pick<Lean, "folders" | "environment">,
  spawner: ChildProcessSpawner["Service"],
): Effect.Effect<readonly string[] | undefined> =>
  Effect.scoped(
    Effect.gen(function* () {
      const env = yield* lean.environment("check", { ...process.env })
      const handle = yield* spawner.spawn(
        // The project's own settings may name a program that watches files; it is not started.
        ChildProcess.make(
          "git",
          ["-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
          {
            cwd: lean.folders.project,
            env,
            extendEnv: false,
            stdin: "ignore",
            stderr: "ignore",
            killSignal: "SIGKILL",
          },
        ),
      )
      const [output, exit] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode], {
        concurrency: 2,
      })
      return Number(exit) === 0 ? output.split("\0").filter(Boolean) : undefined
    }),
  ).pipe(
    Effect.timeoutOption(LIMIT),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  )
