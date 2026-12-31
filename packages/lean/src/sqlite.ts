export * as LeanSqlite from "./sqlite.js"

export { open } from "#sqlite"

export type Value = string | number | bigint | null | Uint8Array

/** The part of SQLite that both runtimes offer, so no feature imports a runtime's own module. */
export interface Connection {
  readonly exec: (sql: string) => void
  readonly run: (sql: string, ...values: readonly Value[]) => void
  readonly all: (sql: string, ...values: readonly Value[]) => Record<string, Value>[]
  /** Runs `body` as one write: all of it or nothing. */
  readonly transaction: <A>(body: () => A) => A
  readonly close: () => void
}
