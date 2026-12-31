export * as LeanAskRoute from "./route.js"

import { Effect } from "effect"
import type { Lean } from "../lean.js"
import type { Access, Source } from "./source.js"

export interface Input {
  readonly queries: readonly string[]
  /** What the caller named. */
  readonly source?: string
  readonly path?: string
  /** Whether the path is a folder of the project. */
  readonly folder: boolean
  readonly sources: readonly Source[]
}

const SESSION = /\bses_[A-Za-z0-9]+/
const QUOTED = /"([^"\n]+)"|`([^`\n]+)`|“([^”\n]+)”|(?<![\p{L}\p{N}])'([^'\n]+)'(?![\p{L}\p{N}])/gu
const FAILURE =
  /error|exception|fail(?:ed|ure)|fatal|panic|traceback|cannot|can't|could not|denied|refused|not found|undefined|timed out/i

/** A piece of text in quotes that reads like a message about a failure. */
const quotesFailure = (query: string) =>
  [...query.matchAll(QUOTED)].some((found) => FAILURE.test(found.slice(1).find(Boolean) ?? ""))

/** Which sources a script can tell without a question; nothing when it cannot. */
export function byScript(input: Input): readonly string[] | undefined {
  if (input.source !== undefined) return [input.source]
  if (input.path !== undefined) return input.folder ? ["docs", "code"] : ["file"]
  if (input.queries.some((query) => SESSION.test(query) || quotesFailure(query))) return ["log"]
  return undefined
}

/** Every source at or above the limit, and without one the best two. */
export function choose(names: readonly string[], weights: ReadonlyMap<string, number>, least: number) {
  const ordered = names.toSorted((left, right) => (weights.get(right) ?? 0) - (weights.get(left) ?? 0))
  const likely = ordered.filter((name) => (weights.get(name) ?? 0) >= least)
  return likely.length ? likely : ordered.slice(0, 2)
}

// [SOT:policy:ask-route] which sources a question goes to: a script where it can tell, else one decision
export const route = Effect.fn("LeanAsk.route")(function* (
  lean: Pick<Lean, "services" | "settings">,
  access: Pick<Access, "session" | "agent">,
  input: Input,
) {
  const told = byScript(input)
  const found = told && input.sources.filter((source) => told.includes(source.name))
  if (found?.length) return found
  const open = input.sources.filter((source) => !source.needsPath)
  if (open.length < 2) return open
  const names = open.map((source) => source.name)
  const least = lean.settings().ask.source_min
  const decided = yield* lean.services.decisions.ask({
    point: "ask_route",
    session: access.session,
    agent: access.agent,
    question: "Where is the answer to this question?",
    questionSet: "ask_route/1",
    input: { question: input.queries },
    questions: open.map((source) => ({ value: source.name, text: `The answer to this is in ${source.holds}.` })),
    rule: {
      name: `every source from ${least}, else the best two`,
      choose: (weights) => choose(names, weights, least).join(","),
    },
  })
  // Nobody could tell, so nothing is left out.
  if (!decided) return open
  const chosen = choose(names, decided.weights, least)
  return open.filter((source) => chosen.includes(source.name))
})
