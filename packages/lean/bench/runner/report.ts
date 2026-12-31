export * as LeanBenchReport from "./report.js"

import type { Tokens } from "../../src/lines.js"
import type { Result } from "./index.js"

export interface Summary {
  readonly setup: string
  readonly runs: number
  readonly solved: number
  readonly passRate: number
  /** Real money of all runs, failed ones included. */
  readonly costUsd: number
  /** Normal price of all runs, also when a subscription paid. */
  readonly listUsd: number
  /** The main number; missing when nothing was solved. */
  readonly costPerSolvedUsd?: number
  readonly listPerSolvedUsd?: number
  readonly meanTookMs: number
  readonly tokens: Tokens
}

/** A run that broke, as `broken.jsonl` holds it; `known` is false when `usd` is the most it was allowed to spend. */
export interface Lost {
  /** The same as in `open.json` while the run was open; lines of earlier versions have none. */
  readonly id?: string
  readonly task: string
  readonly arm: string
  readonly run: number
  readonly usd: number
  readonly known: boolean
}

/** What the broken runs cost, in one line; nothing without one. */
export function broken(runs: readonly Lost[]) {
  if (!runs.length) return undefined
  const sum = (own: readonly Lost[]) => `$${own.reduce((total, run) => total + run.usd, 0).toFixed(4)}`
  const open = runs.filter((run) => !run.known)
  const bound = open.length ? `; ${sum(open)} of it is an upper bound` : ""
  return `Broken runs: ${sum(runs)} spent, in no arm above${bound}.`
}

/** One line per arm, in the order of their names. */
export function summarize(results: readonly Result[]): Summary[] {
  return [...new Set(results.map((result) => result.setup))].sort().map((setup) => {
    const own = results.filter((result) => result.setup === setup)
    const solved = own.filter((result) => result.passed).length
    const sum = (value: (result: Result) => number) => own.reduce((total, result) => total + value(result), 0)
    const costUsd = sum((result) => result.costUsd)
    const listUsd = sum((result) => result.listUsd)
    return {
      setup,
      runs: own.length,
      solved,
      passRate: solved / own.length,
      costUsd,
      listUsd,
      ...(solved ? { costPerSolvedUsd: costUsd / solved, listPerSolvedUsd: listUsd / solved } : {}),
      meanTookMs: sum((result) => result.tookMs) / own.length,
      tokens: {
        input: sum((result) => result.byType.input),
        cacheRead: sum((result) => result.byType.cacheRead),
        cacheWrite: sum((result) => result.byType.cacheWrite),
        output: sum((result) => result.byType.output),
        reasoning: sum((result) => result.byType.reasoning),
      },
    }
  })
}
