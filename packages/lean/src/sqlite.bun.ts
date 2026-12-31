import { Database } from "bun:sqlite"
import { LeanFolder } from "./folder.js"
import type { Connection, Value } from "./sqlite.js"

export function open(file: string, options: { readonly readonly?: boolean } = {}): Connection {
  if (!options.readonly) LeanFolder.secure(file)
  const database = new Database(file, options.readonly ? { readonly: true } : { create: true, readwrite: true })
  database.run("PRAGMA busy_timeout = 5000")
  database.run("PRAGMA foreign_keys = ON")
  return {
    exec: (sql) => void database.exec(sql),
    run: (sql, ...values) => void database.query(sql).run(...(values as Value[])),
    all: (sql, ...values) => database.query(sql).all(...(values as Value[])) as Record<string, Value>[],
    transaction: (body) => database.transaction(body).immediate(),
    close: () => database.close(),
  }
}
