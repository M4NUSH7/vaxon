import { appendFileSync, existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { LeanFeatures } from "../../../src/features"
import type { Register } from "../../../src/lean"
import { LeanServices } from "../../../src/services"

const keep = (value: unknown) => appendFileSync(process.env.LEAN_TEST_LINES!, `${JSON.stringify(value)}\n`)

/** Stands in for the activity log: every line a feature writes goes to the file LEAN_TEST_LINES. */
const register: Register = (lean) =>
  lean.provide("log", {
    ...LeanServices.INERT.log,
    write: (entry) =>
      Effect.sync(() => {
        keep(entry)
        return entry.id ?? ""
      }),
  })

const place = LeanFeatures.ALL.findIndex((feature) => feature.folder === "log")
if (place < 0) throw new Error("There is no log to stand in for")
Object.assign(LeanFeatures.ALL[place]!, { register })

/** The limits themselves stay as they are; the file also says when they are registered. */
const limits = LeanFeatures.ALL.findIndex((feature) => feature.folder === "limits")
if (limits < 0) throw new Error("There are no limits to watch")
const real = LeanFeatures.ALL[limits]!.register
/** The provider LEAN_TEST_SUBSCRIPTION is a subscription until the file LEAN_TEST_SUBSCRIPTION_END is in the project. */
const allowances = (project: string) =>
  Effect.sync(() => {
    const { LEAN_TEST_SUBSCRIPTION: providerID, LEAN_TEST_SUBSCRIPTION_END: end } = process.env
    if (!providerID || (end && existsSync(path.join(project, end)))) return []
    return [{ providerID, window: "rolling" as const, used: 0.5 }]
  })
const watched: Register = (lean) =>
  Effect.sync(() => keep({ kind: "registered" })).pipe(
    Effect.andThen(real({ ...lean, host: { ...lean.host, allowances: () => allowances(lean.folders.project) } })),
  )
Object.assign(LeanFeatures.ALL[limits]!, { register: watched })

/** The clock jumps by the milliseconds in the file clock.txt of the project, as when the PC slept or the time was set. */
const now = Date.now
const jump = { ms: 0 }
setInterval(() => {
  const file = path.join(process.cwd(), "clock.txt")
  if (existsSync(file)) jump.ms = Number(readFileSync(file, "utf8")) || 0
}, 50).unref()
Date.now = () => now() + jump.ms
