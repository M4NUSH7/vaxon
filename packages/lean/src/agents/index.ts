export * as LeanAgents from "./index.js"

import { Effect } from "effect"
import type { AgentFile, Rule } from "../agent-file.js"
import type { Register } from "../lean.js"

/** Rules in the order of the engine, last match wins; an agent whose lists are not turned into rules yet may do nothing. */
export function permissions(file: AgentFile): readonly Rule[] {
  const limited = [file.tools, file.shell, file.edit, file.skills, file.agents].some((list) => list !== undefined)
  return limited ? [{ action: "*", resource: "*", effect: "deny" }] : []
}

export const register: Register = () => Effect.void
