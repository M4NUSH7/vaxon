import { DatabaseSync } from "node:sqlite"
import type { Connection, Value } from "./sqlite.js"

export function open(file: string, options: { readonly readonly?: boolean } = {}): Connection {
  const database = new DatabaseSync(file, { readOnly: options.readonly ?? false })
  database.exec("PRAGMA busy_timeout = 5000")
  database.exec("PRAGMA foreign_keys = ON")
  return {
    exec: (sql) => database.exec(sql),
    run: (sql, ...values) => void database.prepare(sql).run(...values),
    all: (sql, ...values) => database.prepare(sql).all(...values) as Record<string, Value>[],
    transaction: (body) => {
      database.exec("BEGIN IMMEDIATE")
      try {
        const result = body()
        database.exec("COMMIT")
        return result
      } catch (error) {
        database.exec("ROLLBACK")
        throw error
      }
    },
    close: () => database.close(),
  }
}
