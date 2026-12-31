export * as LeanDecision from "./index.js"

import type { Register } from "../lean.js"
import { LeanChain } from "./chain.js"

export const register: Register = (lean) =>
  lean.provide(
    "decisions",
    LeanChain.make({
      generate: lean.ctx.experimental.generate,
      storage: lean.ctx.storage,
      settings: lean.settings,
      log: () => lean.services.log,
    }),
  )
