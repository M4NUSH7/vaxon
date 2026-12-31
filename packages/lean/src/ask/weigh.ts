export * as LeanAskWeigh from "./weigh.js"

import { Effect } from "effect"
import type { Lean } from "../lean.js"
import { LeanSecrets } from "../secrets.js"
import type { Access, Passage, Weigh } from "./source.js"

/** Characters in one request, about 50,000 tokens. A block that is longer alone is not weighed. */
const MOST = 200_000
const AT_ONCE = 4

interface Item {
  readonly index: number
  readonly block: Passage
}

/** The blocks in their order, as many together as fit into one request. */
function parts(blocks: readonly Passage[]) {
  const found: Item[][] = []
  let size = MOST
  blocks.forEach((block, index) => {
    if (block.text.length > MOST) return
    size += block.text.length
    if (size > MOST) {
      found.push([])
      size = block.text.length
    }
    found.at(-1)!.push({ index, block })
  })
  return found
}

// [SOT:policy:ask-weigh] one yes or no question per block and wording; the best wording counts
export const make =
  (
    lean: Pick<Lean, "services">,
    access: Pick<Access, "session" | "agent">,
    source: string,
    limits: { readonly sure: number; readonly unsure: number },
  ): Weigh =>
  (queries, blocks) =>
    Effect.gen(function* () {
      const result = blocks.map((): number | undefined => undefined)
      const ask = Effect.fnUntraced(function* (part: readonly Item[]) {
        const name = (text: number, wording: number) => `text${text + 1}.wording${wording + 1}`
        const best = (weights: ReadonlyMap<string, number>, text: number) =>
          Math.max(...queries.map((_, wording) => weights.get(name(text, wording)) ?? 0))
        const decided = yield* lean.services.decisions.ask({
          point: "ask_read",
          session: access.session,
          agent: access.agent,
          question: `Which text of the source ${source} contains the answer?`,
          questionSet: "ask_read/1",
          input: {
            texts: part.map(({ block }, text) => ({
              number: text + 1,
              where: `${block.ref}:${block.firstLine}`,
              text: block.text,
            })),
          },
          questions: part.flatMap((_, text) =>
            queries.map((query, wording) => ({
              value: name(text, wording),
              text: `Text ${text + 1} contains the answer to: ${query}`,
            })),
          ),
          rule: {
            name: `the best weight; sure from ${limits.sure}, unsure from ${limits.unsure}`,
            choose: (weights) => {
              const order = part.map((_, text) => best(weights, text))
              const top = order.indexOf(Math.max(...order))
              if (order[top]! < limits.unsure) return "none"
              const { ref, firstLine } = part[top]!.block
              return LeanSecrets.redact(`${ref}:${firstLine} with ${order[top]}`)
            },
          },
        })
        if (decided) part.forEach(({ index }, text) => (result[index] = best(decided.weights, text)))
      })
      yield* Effect.forEach(parts(blocks), ask, { concurrency: AT_ONCE, discard: true })
      return result
    })
