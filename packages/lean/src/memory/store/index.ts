export * as LeanMemoryStore from "./index.js"

import { Effect } from "effect"
import type { Register } from "../../lean.js"
import { LeanMemory } from "./store.js"

// [SOT:feature:memory-store] facts of this project in `.lean/memory.db`
export const register: Register = Effect.fn("LeanMemoryStore.register")(function* (lean) {
  yield* lean.provide("memory", yield* LeanMemory.make(lean))
})
