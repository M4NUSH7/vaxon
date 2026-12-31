export * as LeanMemoryChain from "./chain.js"

import { createHash } from "node:crypto"
import type { Connection, Value } from "../../sqlite.js"

export type Row = Readonly<Record<string, Value>>

// The order is part of the checksum: a new column goes into a new form with its own first word.
const FORM = "fact/1"
const COLUMNS = [
  "id",
  "category",
  "text",
  "why",
  "scope",
  "trust",
  "session",
  "events",
  "quote",
  "files",
  "tags",
  "git_commit",
  "valid_from",
  "replaces",
  "decision_id",
  "created_at",
] as const

// [SOT:format:fact-checksum] SHA-256 over the UTF-8 bytes of a JSON list: form, checksum before, then the columns
export const hash = (row: Row, before: Value) =>
  createHash("sha256")
    .update(JSON.stringify([FORM, before, ...COLUMNS.map((column) => row[column] ?? null)]), "utf8")
    .digest("hex")

/** Whether a row still holds what was stored. */
export const unchanged = (row: Row) => hash(row, row.prev_hash) === row.hash

/** Whether every fact matches its checksum and the one before it, none is missing, and only a replacement ended one. */
export function intact(db: Connection) {
  // One statement, so a fact that another program adds meanwhile is in both or in neither.
  const joined = db.all(
    `SELECT s.facts AS state_facts, s.last_hash AS state_hash, f.*
       FROM chain_state s LEFT JOIN facts f ORDER BY f.rowid`,
  )
  const state = joined[0]
  if (!state) return false
  const rows = joined.filter((row) => row.hash !== null)
  if (state.state_facts !== rows.length || state.state_hash !== (rows.at(-1)?.hash ?? "")) return false
  if (!rows.every((row, index) => row.prev_hash === (rows[index - 1]?.hash ?? "") && unchanged(row))) return false
  const ends = db.all(
    `SELECT f.id FROM facts f LEFT JOIN fact_ends e ON e.fact_id = f.replaces AND e.replaced_by = f.id
       WHERE f.replaces IS NOT NULL AND e.fact_id IS NULL
     UNION ALL
     SELECT e.fact_id FROM fact_ends e LEFT JOIN facts f ON f.id = e.replaced_by AND f.replaces = e.fact_id
       WHERE f.id IS NULL
     LIMIT 1`,
  )
  return ends.length === 0
}
