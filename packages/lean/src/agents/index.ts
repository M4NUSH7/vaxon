export * as LeanAgents from "./index.js"

import { Agent } from "@vaxon/schema/agent"
import { Session } from "@vaxon/schema/session"
import { Tool } from "@vaxon/schema/tool"
import { Effect, Exit, Scope } from "effect"
import { readlinkSync, realpathSync } from "node:fs"
import path from "node:path"
import type { Lean, Register } from "../lean.js"
import { asks, belowLean, keepsGeneral, stricter, unsettled, writesMemory } from "./rules.js"

export { permissions } from "./rules.js"

const CLOSED = "Files below .lean/ are written by the tool itself, no agent may change them"

/** The hooks in place, and how many switches need them. */
const shared = new WeakMap<Lean, { readonly scope: Scope.Closeable; users: number }>()

// [SOT:feature:agents] enforces for agents what the rules of their file cannot say; two switches share one registration
export const register: Register = Effect.fn("LeanAgents.register")(function* (lean) {
  const held = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const held = shared.get(lean) ?? { scope: Scope.makeUnsafe(), users: 0 }
      held.users++
      shared.set(lean, held)
      return held
    }),
    (held) =>
      Effect.suspend(() => {
        if (--held.users > 0) return Effect.void
        shared.delete(lean)
        return Scope.close(held.scope, Exit.void)
      }),
  )
  if (held.users === 1) yield* hooks(lean).pipe(Scope.provide(held.scope))
})

const hooks = Effect.fnUntraced(function* (lean: Lean) {
  /** An agent from a `.jsonc` file always; any other one only while there is a log or a memory to protect. */
  const covered = (agent: string | undefined) => {
    const settings = lean.settings()
    if (settings.log.enabled || settings.memory.enabled) return true
    return agent !== undefined && lean.agentFile(agent) !== undefined
  }
  const info = (agent: string) =>
    lean.ctx.agent.get({ agentID: Agent.ID.make(agent) }).pipe(
      Effect.map((found) => found.data),
      Effect.orElseSucceed(() => undefined),
    )
  const absolute = (file: string) => path.resolve(lean.ctx.location.directory, file)
  const closed = (file: string) => [file, absolute(file), real(absolute(file))].some(belowLean)

  yield* lean.ctx.permission.hook("evaluate", (event) =>
    Effect.gen(function* () {
      const deny = (message: string) => void Object.assign(event, { effect: "deny", message })
      if (event.action === "subagent")
        for (const target of event.resources)
          if (yield* startsHidden(lean, info, covered(event.agent), target))
            return deny(`Agent ${target} is hidden, no other agent can start it`)
      if (covered(event.agent)) {
        if (writesMemory(event.action)) return deny("No agent may write memory")
        if (event.action === "edit" && event.resources.some(closed)) return deny(CLOSED)
      }
      const file = event.agent === undefined ? undefined : lean.agentFile(event.agent)
      if (!file || !event.agent || event.effect === "deny") return
      const paths = ["edit", "read", "external_directory"].includes(event.action)
      const resources = event.resources.map((item) => (paths ? [item, absolute(item)] : [item]))
      const session = yield* lean.ctx.session.get({ sessionID: Session.ID.make(event.sessionID) }).pipe(
        Effect.map((found) => found.permissions),
        Effect.orElseSucceed(() => undefined),
      )
      const rules = { agent: (yield* info(event.agent))?.permissions ?? [], session: session ?? [] }
      if (keepsGeneral(file, event.action))
        event.effect = stricter(event.effect, unsettled(file, rules, event.action, resources))
      // Here a saved answer allowed what the file wants to be asked every time.
      else if (asks(file, rules, event.action, resources)) event.effect = "ask"
    }),
  )
  // From inside the folder a path no longer names it.
  yield* lean.ctx.tool.hook("execute.before", (event) => {
    if (event.tool !== "cd" || !covered(event.agent)) return Effect.void
    const target = (event.input as { readonly path?: unknown } | undefined)?.path
    return typeof target === "string" && closed(target.trim())
      ? Effect.fail(new Tool.Error({ message: CLOSED }))
      : Effect.void
  })
})

/** Where a write to this path ends up: its links are followed, also when the last folders or the file are not there yet. */
function real(file: string, links = 0): string {
  try {
    return realpathSync.native(file)
  } catch {
    const parent = path.dirname(file)
    if (parent === file) return file
    const folder = real(parent, links)
    const target = links < MAX_LINKS ? linkOf(file) : undefined
    return target === undefined ? path.join(folder, path.basename(file)) : real(path.resolve(folder, target), links + 1)
  }
}

/** Links that lead in a circle end here; a system gives up at about as many. */
const MAX_LINKS = 40

function linkOf(file: string) {
  try {
    return readlinkSync(file)
  } catch {
    return undefined
  }
}

/** The memory agent and every other hidden one start by themselves only. */
const startsHidden = Effect.fnUntraced(function* (
  lean: Lean,
  info: (agent: string) => Effect.Effect<Agent.Info | undefined>,
  covered: boolean,
  target: string,
) {
  if (lean.agentFile(target)?.hidden) return true
  if (!covered) return false
  const { memory } = lean.settings()
  return (memory.enabled && target === memory.agent) || (yield* info(target))?.hidden === true
})
