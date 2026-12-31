export * as LeanMemoryAgent from "./index.js"

import { Effect } from "effect"
import type { Register } from "../../lean.js"

export const register: Register = () => Effect.void
