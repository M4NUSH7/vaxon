import { Effect } from "effect"
import { LeanFeatures } from "../../src/features"
import type { Register } from "../../src/lean"

/**
 * Stands in for the router: a session without a pick gets the model "routed". It is loaded into the server before it
 * starts. LEAN_TEST_STORE delays storing or makes it fail.
 */
const register: Register = Effect.fnUntraced(function* (lean) {
  const storage = lean.ctx.storage
  const set = storage.set
  const broken: Record<string, typeof set> = {
    delayed: (key, value) => Effect.sleep("700 millis").pipe(Effect.andThen(set(key, value))),
    failing: () => Effect.die(new Error("the disk is full")),
  }
  Object.assign(storage, { set: broken[process.env.LEAN_TEST_STORE ?? ""] ?? set })
  yield* lean.ctx.session
    .hook("prompt", (event) =>
      Effect.gen(function* () {
        if (yield* lean.picked(event.sessionID)) return
        const model = { providerID: "test", id: "routed" } as never
        yield* lean.ctx.session.switchModel({ sessionID: event.sessionID, model })
      }).pipe(Effect.orDie),
    )
    .pipe(Effect.orDie)
})

const place = LeanFeatures.ALL.findIndex((feature) => feature.folder === "router/attach")
if (place < 0) throw new Error("There is no router to stand in for")
Object.assign(LeanFeatures.ALL[place]!, { register })
