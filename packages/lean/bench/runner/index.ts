export * as LeanBench from "./index.js"

import type { Tokens } from "../../src/lines.js"

/** One task of the benchmark: a folder with the files to start from, what is asked, and the command that judges it. */
export interface Task {
  readonly id: string
  /** The files to start from, by relative path. */
  readonly files: Readonly<Record<string, string>>
  /** Sent one after the other in one session, each after the turn before has ended. */
  readonly prompts: readonly string[]
  /** Files written into the project just before each prompt, by relative path. */
  readonly turns?: readonly Readonly<Record<string, string>>[]
  /** Runs in the project folder after the last turn; exit code 0 is a pass. It is never shown to the model. */
  readonly check: string
  /** For all turns together. */
  readonly timeoutMs: number
}

/** One run of one task with one set of switches. */
export interface Result {
  readonly task: string
  readonly setup: string
  readonly run: number
  readonly passed: boolean
  readonly costUsd: number
  readonly listUsd: number
  readonly tokens: number
  readonly byType: Tokens
  readonly tookMs: number
  /** Why the run did not end normally; a run stopped by a time or money limit, or for a missing price, never passes. */
  readonly failure?: "failed" | "timeout" | "limit"
}
