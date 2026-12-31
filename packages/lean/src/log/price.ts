export * as LeanLogPrice from "./price.js"

import { Effect } from "effect"
import type { Lean } from "../lean.js"

interface Tokens {
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cache: { readonly read: number; readonly write: number }
}

/** The list price of one call; nothing for a model without a known price. */
export const price = (lean: Lean) =>
  Effect.fnUntraced(function* (model: { providerID: string; id: string }, tokens: Tokens) {
    const listed = yield* lean.ctx.model.list().pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    const costs = listed?.data.find((item) => item.providerID === model.providerID && item.id === model.id)?.cost
    const context = tokens.input + tokens.cache.read + tokens.cache.write
    const cost =
      costs
        ?.filter((item) => item.tier && context > item.tier.size)
        .toSorted((left, right) => right.tier!.size - left.tier!.size)[0] ?? costs?.find((item) => !item.tier)
    if (!cost) return undefined
    return (
      (tokens.input * cost.input +
        (tokens.output + tokens.reasoning) * cost.output +
        tokens.cache.read * cost.cache.read +
        tokens.cache.write * cost.cache.write) /
      1_000_000
    )
  })
