export * as LeanAgentFile from "./agent-file.js"

import { Schema } from "effect"
import { ModelName } from "./settings.js"

const optional = Schema.optionalKey
const Texts = Schema.Array(Schema.String)
const Rules = Schema.Struct({ allow: optional(Texts), ask: optional(Texts) })

// [SOT:schema:agent-file] one agent in `agents/<name>.jsonc`; a missing field means the general setting, an empty list nothing
export const AgentFile = Schema.Struct({
  description: optional(Schema.String),
  mode: optional(Schema.Literals(["primary", "subagent", "all"])),
  hidden: optional(Schema.Boolean),
  model: optional(Schema.Union([Schema.Literal("auto"), ModelName])),
  allowed_models: optional(Schema.Array(ModelName)),
  system: optional(Schema.String),
  /** Path of a text file, relative to the agent's file. */
  system_file: optional(Schema.String),
  tools: optional(Texts),
  shell: optional(Rules),
  edit: optional(Rules),
  skills: optional(Texts),
  agents: optional(Texts),
  memory: optional(Schema.Literals(["read", "none"])),
  limits: optional(
    Schema.Struct({
      minutes: optional(Schema.Finite.check(Schema.isGreaterThan(0))),
      dollars: optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
      steps: optional(Schema.Int.check(Schema.isGreaterThan(0))),
    }),
  ),
  options: optional(Schema.Record(Schema.String, Schema.Json)),
})
export type AgentFile = typeof AgentFile.Type

export interface Rule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}
