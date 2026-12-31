export * as LeanAskAfter from "./index.js"

import type { Register } from "../../lean.js"
import { LeanAskHint } from "../hint.js"

/** The end of the memory hint, registered after the router; `ask` starts it before the router. */
export const register: Register = (lean) => LeanAskHint.finish(lean)
