export * as ChecksReceipt from "./receipt.js"

import type { Receipt } from "../lines.js"

export type Entry = Receipt["checks"][number]

export interface Input {
  /** Every configured check, also those that did not run. */
  readonly checks: readonly Entry[]
  readonly weakened: readonly string[]
  /** The turn changed `lean.checks`, so what ran may not be what the project asks for now. */
  readonly edited?: boolean
  /** Why the whole turn cannot count. */
  readonly stopped?: string
}

// [SOT:seam:verdict] PROVEN only when every configured check ran and passed after the last change
export function of(input: Input): Receipt {
  const failed = input.checks.some((check) => check.state === "failed" || check.state === "timeout")
  const passed = input.checks.filter((check) => check.state === "passed")
  const missing = input.checks.filter((check) => check.state === "not_run")
  const noFull = !input.checks.some((check) => check.level === "full")
  const why = [
    ...(input.stopped ? [input.stopped] : []),
    ...(input.checks.length ? [] : ["no checks are configured"]),
    ...(missing.length ? [`not run: ${missing.map((check) => check.command).join(", ")}`] : []),
    ...(noFull && input.checks.length ? ["no full checks are configured"] : []),
    ...(input.edited ? ["the turn changed lean.checks, the commands of its start were used"] : []),
  ]
  return {
    verdict:
      input.stopped || failed || !passed.length
        ? "UNPROVEN"
        : missing.length || noFull || input.edited
          ? "CHECKED"
          : "PROVEN",
    checks: [...input.checks],
    weakened: [...input.weakened],
    ...(why.length ? { why: why.join("; ") } : {}),
  }
}

/** The one line a person sees at the end of a turn; the model never reads it. */
export function line(receipt: Receipt) {
  const failed = receipt.checks.filter((check) => check.state === "failed" || check.state === "timeout")
  const why = [
    ...(failed.length ? [`failed: ${failed.map((check) => check.command).join(", ")}`] : []),
    ...(receipt.why ? [receipt.why] : []),
  ].join("; ")
  const weakened = receipt.weakened.length ? `; tests removed or weakened: ${receipt.weakened.join(", ")}` : ""
  // Commands and file names come from the project: no control character of theirs reaches a terminal.
  return `Checks: ${receipt.verdict}${why ? `: ${why}` : ""}${weakened}`.replace(/\p{Cc}+/gu, " ")
}

/** The end of a long output: where a test run names what failed. */
export const tail = (text: string, length: number) => (text.length > length ? `…${text.slice(-length)}` : text)

const SENT = 4_000

/** What the model gets when a check failed. */
export function sendBack(
  runs: ReadonlyArray<{
    readonly command: string
    readonly state: string
    readonly exit?: number
    readonly output: string
  }>,
  round: number,
  max: number,
) {
  return [
    `The project's checks failed after your changes (return ${round} of ${max}).`,
    "Fix the cause. Do not remove, skip or weaken a test or a check to make them pass.",
    ...runs
      .filter((run) => run.state !== "passed")
      .map(
        (run) =>
          `\n$ ${run.command}\n(${run.state === "timeout" ? "timed out" : `exit ${run.exit ?? "unknown"}`})\n${tail(run.output, SENT)}`,
      ),
  ].join("\n")
}
