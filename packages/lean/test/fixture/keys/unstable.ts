import { Effect } from "effect"
import { LeanFeatures } from "../../../src/features"
import type { Register } from "../../../src/lean"

/** Stands in for a feature that spoils the prompt cache: it puts something new into the instructions of each request. */
const register: Register = Effect.fnUntraced(function* (lean) {
  const sent = { count: 0 }
  yield* lean.ctx.session
    .hook("context", (event) =>
      Effect.sync(() => {
        event.system.push({ type: "text", text: `Request number ${++sent.count}` })
      }),
    )
    .pipe(Effect.orDie)
})

const place = LeanFeatures.ALL.findIndex((feature) => feature.folder === "output")
if (place < 0) throw new Error("There is no short output to stand in for")
Object.assign(LeanFeatures.ALL[place]!, { register })
