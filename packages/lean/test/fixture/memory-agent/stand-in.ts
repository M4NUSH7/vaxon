import { appendFileSync, existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { LeanFeatures } from "../../../src/features"
import type { Register } from "../../../src/lean"
import type { MarkedFact } from "../../../src/services"

/**
 * Stands in for the log and the memory store. It is loaded into the server before it starts. The test writes the lines
 * to `lines.json`, those of session `*` for every session that has none, and the stored facts to `facts.json`; what is written comes back in `written.jsonl` and
 * `proposed.jsonl`. No decision model answers for the texts in `undecided.json`: the position then stays, as in the store.
 */
const read = (file: string) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [])

const log: Register = (lean) => {
  const at = (name: string) => path.join(lean.folders.project, name)
  return lean.provide("log", {
    write: (entry) =>
      Effect.sync(() => {
        appendFileSync(at("written.jsonl"), `${JSON.stringify(entry)}\n`)
        return "written"
      }),
    attempt: () => Effect.void,
    lines: (session, after = 0) =>
      Effect.sync(() => {
        const all: any[] = read(at("lines.json"))
        const own = all.filter((line) => line.session === session)
        return (own.length ? own : all.filter((line) => line.session === "*")).filter((line) => line.seq > after)
      }),
    sessions: () => Effect.succeed([]),
    attempts: () => Effect.succeed([]),
    live: lean.services.log.live,
    current: () => Effect.succeed({ task: 1, attempt: 1 }),
  })
}

const memory: Register = (lean) => {
  const at = (name: string) => path.join(lean.folders.project, name)
  const positions = new Map<string, number>()
  const waiting = new Set<string>()
  const stored = new Set<string>()
  const facts = () => read(at("facts.json")) as MarkedFact[]
  return lean.provide("memory", {
    find: () => Effect.sync(() => ({ facts: facts(), conflicting: [] })),
    propose: (proposal) =>
      Effect.sync(() => {
        appendFileSync(at("proposed.jsonl"), `${JSON.stringify(proposal)}\n`)
        if (read(at("undecided.json")).includes(proposal.text)) {
          waiting.add(proposal.session)
          return { result: "rejected" as const, reason: "no_decision" as const }
        }
        if (stored.has(proposal.text)) return { result: "rejected" as const, reason: "repeat" as const }
        stored.add(proposal.text)
        appendFileSync(at("stored.jsonl"), `${JSON.stringify(proposal)}\n`)
        return { result: "stored" as const, id: "fact" }
      }),
    related: () => Effect.sync(facts),
    position: (session) => Effect.sync(() => positions.get(session) ?? 0),
    advance: (session, seq) =>
      Effect.sync(() => {
        if (waiting.delete(session)) return
        positions.set(session, seq)
        appendFileSync(at("positions.jsonl"), `${JSON.stringify({ session, seq })}\n`)
      }),
    state: () => Effect.succeed({ facts: 0, rejected: 0, intact: true }),
    list: () => Effect.sync(facts),
  })
}

for (const [folder, register] of [
  ["log", log],
  ["memory/store", memory],
] as const) {
  const place = LeanFeatures.ALL.findIndex((feature) => feature.folder === folder)
  if (place < 0) throw new Error(`There is no ${folder} to stand in for`)
  Object.assign(LeanFeatures.ALL[place]!, { register })
}
