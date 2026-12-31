// Loaded into the tool before it starts: notes what each decision call used, also when no log is kept, with its price.
import { appendFileSync } from "node:fs"
import { Money } from "@vaxon/schema/money"
import { Effect } from "effect"
import { LeanFeatures } from "../../src/features.js"
import type { Register } from "../../src/lean.js"
import { LeanLogPrice } from "../../src/log/price.js"
import type { Call } from "./records.js"

const file = process.env.VAXON_BENCH_CALLS
const decision = LeanFeatures.ALL.find((feature) => feature.folder === "decision")
if (!file || !decision) throw new Error("There is no file to note the decision calls in, or no feature that makes them")
const { register } = decision

const tapped: Register = (lean) => {
  const { ctx } = lean
  const { generate } = ctx.experimental
  // Without a type, the list has chat models only.
  const model = { ...ctx.model, list: () => ctx.model.list({ types: ["decision"] }) }
  const price = LeanLogPrice.price({ ...lean, ctx: { ...ctx, model } })
  const decisions: typeof generate.decisions = (input) =>
    generate.decisions(input).pipe(
      Effect.flatMap((answer) =>
        Effect.gen(function* () {
          const { tokens, cost } = answer
          const used = { input: tokens?.input ?? 0, output: tokens?.output ?? 0 }
          const listed = yield* price(input.model, { ...used, reasoning: 0, cache: { read: 0, write: 0 } })
          const usd = cost ?? listed
          const call: Call = {
            model: `${input.model.providerID}/${input.model.id}`,
            ...used,
            ...(usd === undefined ? {} : { usd }),
          }
          appendFileSync(file, `${JSON.stringify(call)}\n`)
          // The line of the decision then holds the price too, for when the answer is replayed.
          return usd === undefined ? answer : { ...answer, cost: Money.USD.make(usd) }
        }).pipe(Effect.uninterruptible),
      ),
    )
  return register({
    ...lean,
    ctx: { ...ctx, experimental: { ...ctx.experimental, generate: { ...generate, decisions } } },
  })
}
Object.assign(decision, { register: tapped })
