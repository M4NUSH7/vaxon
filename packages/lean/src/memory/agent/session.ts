export * as LeanMemorySession from "./session.js"

import { Agent } from "@vaxon/schema/agent"
import { Session } from "@vaxon/schema/session"
import { Effect } from "effect"
import type { Lean } from "../../lean.js"

const MINUTES = 2

/** The sessions of the memory agent, one for each question. Not below the session it reads: a child reports to its parent and wakes it. */
export function make(lean: Lean) {
  const own = new Set<string>()
  const name = () => lean.settings().memory.agent

  /** Whether a session is one of the agent's own, or gone. Such a session never starts a reading. */
  const skipped = (session: string) =>
    own.has(session)
      ? Effect.succeed(true)
      : lean.ctx.session.get({ sessionID: Session.ID.make(session) }).pipe(
          Effect.map((info) => info.agent === name()),
          Effect.orElseSucceed(() => true),
        )

  /** The agent's answer; nothing when it failed or took too long. */
  const ask = Effect.fn("LeanMemorySession.ask")(function* (session: string, text: string) {
    const sessions = lean.ctx.session
    const source = yield* sessions.get({ sessionID: Session.ID.make(session) })
    const agent = Agent.ID.make(name())
    const model = (yield* lean.ctx.agent.list()).data.find((item) => item.id === agent)?.model
    const created = yield* sessions.create({
      agent,
      title: "Memory",
      metadata: { source: "memory", session: source.id },
      // Last in the order of rules, so no file gives this session a tool.
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
      // Without a model of its own it stays with the one that has seen this session already.
      ...(model || !source.model ? {} : { model: source.model }),
    })
    own.add(created.id)
    // Out of the list of sessions, and never the one the next session takes its model from.
    yield* sessions.update({ sessionID: created.id, archived: true })
    const stop = sessions.interrupt({ sessionID: created.id }).pipe(Effect.ignore)
    return yield* Effect.gen(function* () {
      yield* sessions.prompt({ sessionID: created.id, text })
      yield* sessions.wait({ sessionID: created.id })
      const last = (yield* sessions.context({ sessionID: created.id })).findLast((item) => item.type === "assistant")
      if (last?.type !== "assistant" || last.error || !last.time.completed) return
      return last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
    }).pipe(
      Effect.timeoutOrElse({
        duration: `${lean.agentFile(agent)?.limits?.minutes ?? MINUTES} minutes`,
        orElse: () => stop.pipe(Effect.as(undefined)),
      }),
      Effect.onInterrupt(() => stop),
    )
  })

  return { ask, skipped, forget: (session: string) => void own.delete(session) }
}
