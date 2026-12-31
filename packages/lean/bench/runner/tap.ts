// Loaded into the tool before it starts: notes what each decision call used, also when no log is kept, with its price.
import { randomUUID } from "node:crypto"
import { appendFileSync } from "node:fs"
import { Money } from "@vaxon/schema/money"
import { Cause, Effect } from "effect"
import { LeanFeatures } from "../../src/features.js"
import type { Register } from "../../src/lean.js"
import { LeanLogPrice } from "../../src/log/price.js"
import type { Call, Noted } from "./records.js"

const file = process.env.VAXON_BENCH_CALLS
const decision = LeanFeatures.ALL.find((feature) => feature.folder === "decision")
if (!file || !decision) throw new Error("There is no file to note the decision calls in, or no feature that makes them")
const { register } = decision
const note = (line: Noted) => appendFileSync(file, `${JSON.stringify(line)}\n`)

const tapped: Register = (lean) => {
  const { ctx } = lean
  const { generate } = ctx.experimental
  // Without a type, the list has chat models only.
  const model = { ...ctx.model, list: () => ctx.model.list({ types: ["decision"] }) }
  const price = LeanLogPrice.price({ ...lean, ctx: { ...ctx, model } })
  const ask = (id: string, input: Parameters<typeof generate.decisions>[0]) =>
    generate.decisions(input).pipe(
      // A call that was interrupted stays open: the provider may have charged it.
      Effect.onError((cause) =>
        Cause.hasInterrupts(cause) ? Effect.void : Effect.sync(() => note({ id, state: "failed" })),
      ),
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
          note({ id, state: "answered", ...call })
          // The line of the decision then holds the price too, for when the answer is replayed.
          return usd === undefined ? answer : { ...answer, cost: Money.USD.make(usd) }
        }).pipe(Effect.uninterruptible),
      ),
    )
  const decisions: typeof generate.decisions = (input) =>
    Effect.suspend(() => {
      const id = randomUUID()
      note({ id, state: "started" })
      return ask(id, input)
    })
  return register({
    ...lean,
    ctx: { ...ctx, experimental: { ...ctx.experimental, generate: { ...generate, decisions } } },
  })
}
Object.assign(decision, { register: tapped })
