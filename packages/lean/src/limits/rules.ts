export * as LeanLimitRules from "./rules.js"

export type Scope = "agent" | "session"

/** One limit that counts for a session, with what was used of it; a missing number is no limit. */
export interface Level {
  readonly scope: Scope
  readonly minutes?: number
  readonly dollars?: number
  readonly used: { readonly minutes: number; readonly dollars: number }
}

export interface Hit {
  /** The limit, as the stop line names it. */
  readonly limit: string
  readonly used: string
  /** The same for the model that is asked for its report. */
  readonly text: string
  /** How long running work and the report may still take, in milliseconds. */
  readonly grace: number
}

const MINUTE = 60_000
const short = (value: number) => Number(value.toFixed(3))

/** The first limit that is reached. A money limit of 0 is reached by the first cent spent. */
export function reached(levels: readonly Level[]): Hit | undefined {
  for (const level of levels) {
    const grace = Math.min(1, level.minutes ?? 1) * MINUTE
    if (level.dollars !== undefined && level.used.dollars >= level.dollars && level.used.dollars > 0) {
      const limit = `${level.dollars.toFixed(2)} USD`
      const used = `${level.used.dollars.toFixed(2)} USD`
      return {
        limit: `${level.scope}: ${limit}`,
        used,
        text: `${level.scope} money, limit ${limit}, used ${used}`,
        grace,
      }
    }
    if (level.minutes !== undefined && level.used.minutes >= level.minutes) {
      const limit = `${short(level.minutes)} minutes`
      const used = `${short(level.used.minutes)} minutes`
      return {
        limit: `${level.scope}: ${limit}`,
        used,
        text: `${level.scope} time, limit ${limit}, used ${used}`,
        grace,
      }
    }
  }
  return undefined
}

/**
 * The limits of a subagent: its agent file where that names one, else the general setting. A file cannot raise the money
 * limit, because a project may only lower one.
 */
export function subagent(
  general: { readonly minutes: number; readonly dollars: number },
  file: { readonly minutes?: number; readonly dollars?: number } | undefined,
) {
  return {
    minutes: file?.minutes ?? general.minutes,
    dollars: Math.min(file?.dollars ?? general.dollars, general.dollars),
  }
}
