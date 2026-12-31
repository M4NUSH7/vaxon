export * as LeanAskMemory from "./memory.js"

import { Effect } from "effect"
import type { Lean } from "../../lean.js"
import type { MarkedFact } from "../../services.js"
import type { Access, Passage, Source } from "../source.js"

const REF = "memory:"

/** A fact as the memory tool shows it, one field per line; the mark says whether it can be used as it is. */
const passage = (fact: MarkedFact, against: readonly string[] = []): Passage => ({
  ref: REF + fact.id,
  firstLine: 1,
  text: [
    fact.text,
    ...(fact.why ? [`why: ${fact.why}`] : []),
    `${fact.category}, source: ${fact.trust}, ${new Date(fact.validFrom).toISOString().slice(0, 10)}, quote: ${JSON.stringify(fact.quote)}`,
    `mark: ${fact.mark === "use" ? "use" : `check again (${fact.reason})`}`,
    ...against.map((id) => `contradicts ${REF}${id}`),
  ].join("\n"),
})

export const memory = (lean: Pick<Lean, "services">, access: Access): Source => ({
  name: "memory",
  holds: "what is remembered about this project: decisions, preferences, conventions, lessons and progress",
  whole: true,
  find: (queries, path) =>
    lean.services.memory.find({ session: access.session, agent: access.agent, text: queries.join("\n") }).pipe(
      Effect.map((found) => ({
        passages: found.facts
          .filter(
            (fact) =>
              path === undefined ||
              path === "." ||
              fact.files.some((file) => file === path || file.startsWith(`${path}/`)),
          )
          .map((fact) =>
            passage(
              fact,
              found.conflicting.filter((pair) => pair.includes(fact.id)).map(([a, b]) => (a === fact.id ? b : a)),
            ),
          ),
        notSearched: [],
      })),
    ),
})

/** The facts with these ids, without a search or a decision, and the ids that name none. */
export const records = Effect.fnUntraced(function* (
  lean: Pick<Lean, "services">,
  access: Pick<Access, "session" | "agent">,
  refs: readonly string[],
) {
  const ids = refs.map((ref) => (ref.startsWith(REF) ? ref.slice(REF.length) : ref))
  const { facts } = yield* lean.services.memory.find({ session: access.session, agent: access.agent, text: "", ids })
  return {
    passages: facts.map((fact) => passage(fact)),
    missing: ids.filter((id) => !facts.some((fact) => fact.id === id)),
  }
})
