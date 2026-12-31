export * as LeanScores from "./index.js"

import { readFileSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import type { Register } from "../../lean.js"
import { LeanLines } from "../../lines.js"
import type { Score, Scores } from "../../services.js"
import { ScoreHistory } from "./history.js"
import { ScoreTable } from "./table.js"

/** A public score weighs as much as this many own runs; without one, own results count from this many runs on. */
const PRIOR_RUNS = 10

// [SOT:seam:scores-register] public scores filled by hand in `scores.jsonc`, and own results, both in the data folder
export const register: Register = (lean) =>
  Effect.gen(function* () {
    const history = yield* Effect.acquireRelease(
      Effect.sync(() => ScoreHistory.open(lean.folders.data)),
      (opened) => Effect.sync(() => opened.close()),
    )
    yield* lean.provide("scores", service(path.join(lean.folders.data, "scores.jsonc"), history))
  })

/** Scores only advise, so a file that cannot be used is reported and never stops the work. */
const attempt = <A>(problem: string, body: () => A, otherwise: A) =>
  Effect.try({ try: body, catch: (cause) => cause }).pipe(
    Effect.catch(() => Effect.logWarning(problem).pipe(Effect.as(otherwise))),
  )

function service(file: string, history: ReturnType<typeof ScoreHistory.open>): Scores {
  let last: { readonly text: string; readonly table: ScoreTable.Table } | undefined
  // The file is read each time, so a change counts at once; a refused entry is reported once for each change.
  const table = Effect.gen(function* () {
    const text = yield* attempt(
      `${file} cannot be read`,
      () => {
        try {
          return readFileSync(file, "utf8")
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
          throw error
        }
      },
      undefined,
    )
    if (text === undefined) return []
    if (last?.text === text) return last.table.entries
    last = { text, table: ScoreTable.read(text) }
    for (const problem of last.table.problems) yield* Effect.logWarning(`${file}: ${problem}`)
    return last.table.entries
  })

  const get: Scores["get"] = (model, kind) =>
    Effect.gen(function* () {
      const known = ScoreTable.find(yield* table, model, kind)
      const own = yield* attempt("own results cannot be read", () => history.results(model, kind), undefined)
      return combine(model, known, own)
    })

  return {
    get,
    missing: (models) =>
      Effect.filter(models, (model) =>
        Effect.forEach(LeanLines.TaskKind.literals, (kind) => get(model, kind)).pipe(
          Effect.map((scores) => scores.every((score) => score === undefined)),
        ),
      ),
    learn: (finished) => attempt("a result could not be kept", () => history.add(finished), undefined),
  }
}

/** The public score is the start, and own results take over as runs build up. */
function combine(model: string, known: Score | undefined, own: ScoreHistory.Results | undefined): Score | undefined {
  if (!own) return known
  const runs = `own results (${own.runs} runs)`
  if (!known) {
    if (own.runs < PRIOR_RUNS) return undefined
    return { model, value: own.passes / own.runs, source: runs, date: own.date, version: "own results" }
  }
  return {
    model,
    value: (known.value * PRIOR_RUNS + own.passes) / (PRIOR_RUNS + own.runs),
    source: `${known.source} + ${runs}`,
    date: own.date > known.date ? own.date : known.date,
    version: known.version,
  }
}
