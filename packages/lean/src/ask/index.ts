export * as LeanAsk from "./index.js"

import { CrossSpawnSpawner } from "@vaxon/util/cross-spawn-spawner"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { Context, Effect, Layer } from "effect"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { LeanAgentRules } from "../agents/rules.js"
import type { Register } from "../lean.js"
import { LeanAskHint } from "./hint.js"
import { LeanAskTool } from "./tool.js"

// [SOT:feature:ask] one question to the right source, answered with its exact lines
export const register: Register = Effect.fn("LeanAsk.register")(function* (lean) {
  const spawner = Context.get(yield* Layer.build(LayerNode.compile(CrossSpawnSpawner.node)), ChildProcessSpawner)
  yield* LeanAskTool.add(lean, spawner).pipe(Effect.orDie)
  // `ask` goes under the permission `read`, so a list of tools that lacks it is applied to the request itself.
  yield* lean.ctx.session
    .hook("context", (event) =>
      Effect.sync(() => {
        const file = lean.agentFile(event.agent)
        if (file && !LeanAgentRules.names(file, "ask")) delete event.tools.ask
      }),
    )
    .pipe(Effect.orDie)
  yield* LeanAskHint.start(lean)
})
