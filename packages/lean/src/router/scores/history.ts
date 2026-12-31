export * as ScoreHistory from "./history.js"

import { existsSync, mkdirSync } from "node:fs"
import path from "node:path"
import type { LeanLines } from "../../lines.js"
import type { Scores } from "../../services.js"
import { LeanSql } from "../../sql.js"
import { LeanSqlite } from "../../sqlite.js"

export type Finished = Parameters<Scores["learn"]>[0]

export interface Results {
  readonly runs: number
  readonly passes: number
  /** Day of the newest run that counted. */
  readonly date: string
}

// [SOT:owner:history-db] the only reader and writer of `lean.db`
export function open(folder: string) {
  const file = path.join(folder, "lean.db")
  let database: LeanSqlite.Connection | undefined
  const connect = () => {
    if (database) return database
    mkdirSync(folder, { recursive: true })
    const next = LeanSqlite.open(file)
    try {
      // One write, so that two projects starting at once do not both create the table.
      next.transaction(() => {
        if (next.all("SELECT 1 FROM sqlite_master WHERE name = 'results'").length === 0) next.exec(LeanSql.HISTORY)
      })
    } catch (error) {
      next.close()
      throw error
    }
    database = next
    return next
  }

  return {
    add(attempt: Finished) {
      if (attempt.endedAt === undefined) return
      const [model, effort] = attempt.model.split("#")
      connect().run(
        "INSERT OR REPLACE INTO results VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        // An attempt is only unique within its session.
        `${attempt.session}/${attempt.id}`,
        attempt.taskKind,
        attempt.risk,
        model,
        attempt.effort ?? effort ?? null,
        attempt.hasCheck ? 1 : 0,
        attempt.verdict ?? null,
        attempt.failure ?? null,
        attempt.costUsd ?? null,
        attempt.listUsd ?? null,
        attempt.endedAt,
      )
    },
    /** Runs with a check that either passed or failed because of the model; nothing else says how good it is. */
    results(name: string, kind: LeanLines.TaskKind): Results | undefined {
      if (!database && !existsSync(file)) return undefined
      const [model, effort] = name.split("#")
      const [row] = connect().all(
        `SELECT count(*) AS runs, sum(failure IS NULL) AS passes, max(ended_at) AS latest FROM results
         WHERE model = ? AND effort IS ? AND task_kind = ? AND has_check = 1
           AND (failure = 'model' OR (failure IS NULL AND verdict IN ('PROVEN', 'CHECKED')))`,
        model,
        effort ?? null,
        kind,
      )
      if (!Number(row.runs)) return undefined
      return {
        runs: Number(row.runs),
        passes: Number(row.passes),
        date: new Date(Number(row.latest)).toISOString().slice(0, 10),
      }
    },
    close() {
      database?.close()
      database = undefined
    },
  }
}
