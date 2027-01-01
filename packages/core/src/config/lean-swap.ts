export * as LeanSwap from "./lean-swap.js"

import { FSUtil } from "@vaxon/util/fs-util"
import { Effect, PlatformError, Schedule } from "effect"

const refused = (error: unknown) =>
  error instanceof PlatformError.PlatformError && (FSUtil.isAccessDenied(error) || error.reason._tag === "Busy")

/**
 * Puts a finished file in the place of another. Windows refuses that while anybody has the other one open, so it is
 * tried again for a second; `check` runs before each try.
 */
export const swap = <E = never, R = never>(
  fs: Pick<FSUtil.Interface, "rename">,
  from: string,
  to: string,
  check: Effect.Effect<void, E, R> = Effect.void,
) =>
  check.pipe(
    Effect.andThen(fs.rename(from, to)),
    Effect.retry({ times: 40, schedule: Schedule.spaced("25 millis"), while: refused }),
  )
