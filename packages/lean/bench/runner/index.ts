export * as LeanBench from "./index.js"

/** One task of the benchmark: a folder with the files to start from, what is asked, and the command that judges it. */
export interface Task {
  readonly id: string
  /** The files to start from, by relative path. */
  readonly files: Readonly<Record<string, string>>
  readonly prompt: string
  /** Runs in the project folder after the last turn; exit code 0 is a pass. It is never shown to the model. */
  readonly check: string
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
  readonly tookMs: number
}
