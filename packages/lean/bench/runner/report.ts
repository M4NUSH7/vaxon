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
