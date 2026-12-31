export * as LeanFeatures from "./features.js"

import { LeanPage } from "../page/index.js"
import { LeanAgents } from "./agents/index.js"
import { LeanAgentsLog } from "./agents/log/index.js"
import { LeanAskAfter } from "./ask/after/index.js"
import { LeanAsk } from "./ask/index.js"
import { LeanChecks } from "./checks/index.js"
import { LeanCompaction } from "./compaction/index.js"
import { LeanDecision } from "./decision/index.js"
import { LeanEdits } from "./edits/index.js"
import { LeanKeys } from "./keys/index.js"
import type { Register } from "./lean.js"
import { LeanLimits } from "./limits/index.js"
import { LeanLog } from "./log/index.js"
import { LeanMemoryAgent } from "./memory/agent/index.js"
import { LeanMemoryStore } from "./memory/store/index.js"
import { LeanOutput } from "./output/index.js"
import { LeanRouter } from "./router/attach/index.js"
import { LeanChoice } from "./router/choice/index.js"
import { LeanScores } from "./router/scores/index.js"
import type { Feature } from "./settings.js"

export interface Entry {
  /** Folder below `src/`, except for the page. */
  readonly folder: string
  /** The switch it hangs on. */
  readonly switch: Feature
  /** `first`: before MCP servers and terminals start. `last`: after the engine's own tools and agents are there. */
  readonly stage: "first" | "last"
  readonly register: Register
}

// [SOT:registry:features] the one list of features, in the order they are registered
export const ALL: readonly Entry[] = [
  { folder: "keys", switch: "keys", stage: "first", register: LeanKeys.register },
  { folder: "log", switch: "log", stage: "last", register: LeanLog.register },
  { folder: "decision", switch: "decision", stage: "last", register: LeanDecision.register },
  { folder: "router/scores", switch: "router", stage: "last", register: LeanScores.register },
  { folder: "router/choice", switch: "router", stage: "last", register: LeanChoice.register },
  { folder: "checks", switch: "checks", stage: "last", register: LeanChecks.register },
  // The memory hint starts before the router decides and is added after it, so that the message waits only once.
  { folder: "ask", switch: "ask", stage: "last", register: LeanAsk.register },
  { folder: "router/attach", switch: "router", stage: "last", register: LeanRouter.register },
  { folder: "ask/after", switch: "ask", stage: "last", register: LeanAskAfter.register },
  { folder: "agents", switch: "agents", stage: "last", register: LeanAgents.register },
  { folder: "agents/log", switch: "log", stage: "last", register: LeanAgentsLog.register },
  { folder: "edits", switch: "edits", stage: "last", register: LeanEdits.register },
  { folder: "output", switch: "output", stage: "last", register: LeanOutput.register },
  { folder: "limits", switch: "limits", stage: "last", register: LeanRouter.budgeted(LeanLimits.register) },
  { folder: "memory/store", switch: "memory", stage: "last", register: LeanMemoryStore.register },
  { folder: "memory/agent", switch: "memory", stage: "last", register: LeanMemoryAgent.register },
  { folder: "compaction", switch: "compaction_facts", stage: "last", register: LeanCompaction.register },
  { folder: "../page", switch: "observability", stage: "last", register: LeanPage.register },
]
