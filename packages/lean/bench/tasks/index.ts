export * as LeanTasks from "./index.js"

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Task } from "../runner/index.js"
import { generated } from "./generated.js"
import { item, read } from "./load.js"

const minute = 60_000

// Ids by kind of work; each kind has an even number, so both halves below get the same mix.
const kinds: readonly (readonly [minutes: number, ids: readonly string[]])[] = [
  [
    10,
    [
      "lru-expiry",
      "booking-gaps",
      "split-cents",
      "retry-backoff",
      "task-pool",
      "csv-records",
      "version-order",
      "emitter-changes",
      "build-order",
      "formula-eval",
    ],
  ],
  [
    15,
    [
      "config-layers",
      "cart-totals",
      "stock-holds",
      "path-router",
      "order-states",
      "archive-notes",
      "editor-history",
      "request-limits",
      "plural-messages",
      "ignore-rules",
    ],
  ],
  [40, ["session-ledger", "session-queue"]],
  [30, ["large-region-bug", "large-currency-change"]],
]

/** The one prompt of a task, or those of a long session in the order of their names. */
function prompts(id: string) {
  const files = readdirSync(item(id)).filter((file) => /^prompt(-\d+)?\.md$/.test(file))
  return files.sort().map((file) => readFileSync(join(item(id), file), "utf8"))
}

// The checks of the agent: one example per task that it can see and run, never the hidden check.
const own = `{ "lean": { "checks": { "quick": ["bun example.js"] } } }\n`

/** The whole example.js of every step of a long task: the start example, then one file per later step. */
function examples(id: string, start: string): readonly Readonly<Record<string, string>>[] | undefined {
  const folder = join(item(id), "steps")
  if (!existsSync(folder)) return undefined
  const files = readdirSync(folder)
    .filter((name) => name.endsWith(".js"))
    .sort()
  return [start, ...files.map((name) => readFileSync(join(folder, name), "utf8"))].map((text) => ({
    "example.js": text,
  }))
}

function task(id: string, minutes: number): Task {
  const files = { ...generated[id]?.start, ...read(join(item(id), "start")) }
  const turns = examples(id, files["example.js"] ?? "")
  return {
    id,
    files: {
      "package.json": `{ "name": "${id}", "private": true, "type": "module" }\n`,
      "vaxon.jsonc": own,
      ...files,
    },
    prompts: prompts(id),
    ...(turns ? { turns } : {}),
    // Bun comes first without quotes, so that every shell reads the line the same way.
    check: `bun "${join(item(id), "check.js").replaceAll("\\", "/")}"`,
    timeoutMs: minutes * minute,
  }
}

export const tasks: readonly Task[] = kinds.flatMap(([minutes, ids]) => ids.map((id) => task(id, minutes)))

/** Router settings are tuned on one half and reported on the other. */
export const tuning: readonly Task[] = tasks.filter((_, index) => index % 2 === 0)
export const held: readonly Task[] = tasks.filter((_, index) => index % 2 === 1)
