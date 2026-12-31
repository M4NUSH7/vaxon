import { appendFileSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { LeanFeatures } from "../../../src/features"
import type { Register } from "../../../src/lean"
import type { LeanLines } from "../../../src/lines"
import { INERT, type CheckResult } from "../../../src/services"

/**
 * Stands in for the log, the checks and the memory agent. Their records come from `records.json` in the project, read at
 * each use; a summary that asks for the memory to be read leaves a line in `flushed.txt`.
 */
export interface Records {
  readonly lines?: readonly Partial<LeanLines.Line>[]
  readonly check?: CheckResult
}

const read = (folder: string) =>
  Effect.promise(
    (): Promise<Records> =>
      Bun.file(path.join(folder, "records.json"))
        .json()
        .catch(() => ({})),
  )

const stand = (folder: string, register: Register) => {
  const place = LeanFeatures.ALL.findIndex((feature) => feature.folder === folder)
  if (place < 0) throw new Error(`There is no ${folder} to stand in for`)
  Object.assign(LeanFeatures.ALL[place]!, { register })
}

stand("log", (lean) =>
  lean.provide("log", {
    ...INERT.log,
    lines: () => read(lean.folders.project).pipe(Effect.map((records) => (records.lines ?? []) as LeanLines.Line[])),
  }),
)
stand("checks", (lean) =>
  lean.provide("checks", {
    ...INERT.checks,
    last: () => read(lean.folders.project).pipe(Effect.map((records) => records.check)),
  }),
)
stand("memory/agent", (lean) =>
  lean.provide("memoryWriter", {
    flush: (session) =>
      Effect.sync(() => appendFileSync(path.join(lean.folders.project, "flushed.txt"), `${session}\n`)),
  }),
)
