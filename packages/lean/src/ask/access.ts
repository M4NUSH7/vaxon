export * as LeanAskAccess from "./access.js"

import path from "node:path"
import { Agent } from "@vaxon/schema/agent"
import type { Tool } from "@vaxon/schema/tool"
import { Effect, Semaphore } from "effect"
import { LeanAgentRules } from "../agents/rules.js"
import type { Lean } from "../lean.js"
import type { Access } from "./source.js"
import { LeanAskFiles } from "./sources/files.js"

/** The call of the tool, which the engine shows with a question about a permission. */
export type Caller = Pick<Tool.Context, "sessionID" | "agent" | "messageID" | "id">

// [SOT:policy:ask-memory] whether the rules of the agent and its session leave it the memory; unreadable rules do not
export const remembers = Effect.fnUntraced(function* (
  lean: Pick<Lean, "ctx">,
  caller: Pick<Caller, "sessionID" | "agent">,
) {
  const rules = yield* Effect.all([
    lean.ctx.agent.get({ agentID: Agent.ID.make(caller.agent) }).pipe(Effect.map((found) => found.data.permissions)),
    lean.ctx.session.get({ sessionID: caller.sessionID }).pipe(Effect.map((found) => found.permissions ?? [])),
  ]).pipe(Effect.orElseSucceed(() => undefined))
  return rules !== undefined && !LeanAgentRules.closes(rules.flat(), "memory")
})

// [SOT:policy:ask-access] the engine's own rules for the session and agent that ask, as its read tool applies them
export function make(lean: Pick<Lean, "ctx" | "folders">, caller: Caller): Access {
  const { project } = lean.folders
  const directory = lean.ctx.location.directory
  const known = new Map<string, boolean>()
  // One question to the user at a time, and an answer for all files counts for the next one.
  const lock = Semaphore.makeUnsafe(1)

  const allowed = (action: string, resource: string, save: string) =>
    lean.ctx.permission
      .assert({
        action,
        resources: [resource],
        save: [save],
        sessionID: caller.sessionID,
        agent: caller.agent,
        source: { type: "tool", messageID: caller.messageID, id: caller.id },
      })
      .pipe(
        Effect.as(true),
        // Only a rule against it or a no with a reason; a plain no ends the step, as with every tool.
        Effect.catch(() => Effect.succeed(false)),
      )

  const decide = Effect.fnUntraced(function* (target: string) {
    if (LeanAskFiles.secret(LeanAskFiles.slashed(target))) return false
    const inside = [project, directory].some((folder) => LeanAskFiles.below(folder, target) !== undefined)
    if (inside) return yield* allowed("read", LeanAskFiles.slashed(path.relative(directory, target)) || ".", "*")
    const folder = LeanAskFiles.slashed(path.join(path.dirname(target), "*"))
    return (
      (yield* allowed("external_directory", folder, folder)) &&
      (yield* allowed("read", LeanAskFiles.slashed(target), "*"))
    )
  })

  return {
    session: caller.sessionID,
    agent: caller.agent,
    mayRead: (file) => {
      const target = path.resolve(project, file)
      return lock.withPermit(
        Effect.gen(function* () {
          const before = known.get(target)
          if (before !== undefined) return before
          const may = yield* decide(target)
          known.set(target, may)
          return may
        }),
      )
    },
  }
}
