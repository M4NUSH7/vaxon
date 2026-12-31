import { describe, expect, test } from "bun:test"
import type { StorageDomain } from "@vaxon/plugin/effect/storage"
import type { StorageScanOptions } from "@vaxon/plugin/storage"
import { Effect } from "effect"
import type { Schema } from "effect"
import { ANSWER, LINE } from "./chain.js"
import { cleanup } from "./cleanup.js"

const DAY = 24 * 60 * 60 * 1000
const NOW = 1_800_000_000_000

function memory(entries: Readonly<Record<string, Schema.Json>> = {}) {
  const kept = new Map<string, Schema.Json>(Object.entries(entries))
  const scans: StorageScanOptions[] = []
  const storage: StorageDomain = {
    get: (key) => Effect.sync(() => kept.get(key)),
    set: (key, value) => Effect.sync(() => void kept.set(key, value)),
    remove: (key) => Effect.sync(() => void kept.delete(key)),
    scan: (options) =>
      Effect.sync(() => {
        scans.push(options)
        const limit = options.limit ?? 200
        const all = [...kept.keys()].filter((key) => key.startsWith(options.prefix)).sort()
        const after = options.after
        const remaining = after === undefined ? all : all.filter((key) => key > after)
        const page = remaining.slice(0, limit)
        const next = remaining.length > limit ? page.at(-1) : undefined
        return {
          entries: page.map((key) => ({ key, value: kept.get(key)! })),
          ...(next === undefined ? {} : { next }),
        }
      }),
  }
  return { kept, scans, storage }
}

describe("decision cleanup", () => {
  test("entries of 31 days go and entries of 29 days stay in both prefixes", async () => {
    const old = NOW - 31 * DAY
    const recent = NOW - 29 * DAY
    const store = memory({
      [ANSWER + "old"]: { weights: { "p/a": 1 }, answeredBy: "a/first", at: old },
      [ANSWER + "new"]: { weights: { "p/a": 1 }, answeredBy: "a/first", at: recent },
      [LINE + "old"]: { kind: "decision", id: "old", at: old },
      [LINE + "new"]: { kind: "decision", id: "new", at: recent },
    })
    await Effect.runPromise(cleanup(store.storage, NOW))
    expect([...store.kept.keys()].sort()).toEqual([ANSWER + "new", LINE + "new"])
  })

  test("450 old entries go over more than two pages", async () => {
    const entries: Record<string, Schema.Json> = {}
    for (let index = 0; index < 450; index++)
      entries[ANSWER + String(index).padStart(3, "0")] = { at: NOW - 31 * DAY }
    const store = memory(entries)
    await Effect.runPromise(cleanup(store.storage, NOW))
    expect(store.kept.size).toBe(0)
    const pages = store.scans.filter((options) => options.prefix === ANSWER)
    expect(pages.map((options) => options.limit)).toEqual([200, 200, 200])
    expect(pages.map((options) => options.after !== undefined)).toEqual([false, true, true])
  })

  test("an answer without at goes and a line without a number at stays", async () => {
    const store = memory({
      [ANSWER + "none"]: { weights: { "p/a": 1 }, answeredBy: "a/first" },
      [LINE + "none"]: { kind: "decision", id: "none" },
      [LINE + "text"]: { kind: "decision", id: "text", at: "yesterday" },
    })
    await Effect.runPromise(cleanup(store.storage, NOW))
    expect([...store.kept.keys()].sort()).toEqual([LINE + "none", LINE + "text"])
  })

  test("keys with another prefix are never touched", async () => {
    const old = NOW - 40 * DAY
    const store = memory({
      "decision.answer": { weights: {}, answeredBy: "a/first" },
      "decision.note.old": { at: old },
      "other.decision.line.old": { at: old },
      [ANSWER + "old"]: { weights: {}, answeredBy: "a/first", at: old },
      [LINE + "old"]: { kind: "decision", at: old },
    })
    await Effect.runPromise(cleanup(store.storage, NOW))
    expect([...store.kept.keys()].sort()).toEqual(["decision.answer", "decision.note.old", "other.decision.line.old"])
  })
})
