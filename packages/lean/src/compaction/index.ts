export * as LeanCompaction from "./index.js"

import { Cause, Effect, Scope } from "effect"
import type { Register } from "../lean.js"
import type { Line } from "../lines.js"
import type { Compaction } from "../services.js"
import { LeanCompactionFacts } from "./facts.js"

/** Marks the message that carries the facts, so that each summary gets them once. */
export const SOURCE = "compaction_facts"

const started = (lines: readonly Line[]) => lines.flatMap((line) => (line.kind === "agent" ? [line.child] : []))

export const register: Register = Effect.fnUntraced(function* (lean) {
  const scope = yield* Scope.Scope

  const facts: Compaction["facts"] = Effect.fn("LeanCompaction.facts")(function* (session) {
    const lines = yield* lean.services.log.lines(session)
    // Subagents start subagents of their own; a set that grows while it is read visits each one once.
    const sessions = new Set([session, ...started(lines)])
    const children: Line[] = []
    for (const child of sessions) {
      if (child === session) continue
      const theirs = yield* lean.services.log.lines(child)
      children.push(...theirs)
      for (const next of started(theirs)) sessions.add(next)
    }
    return LeanCompactionFacts.collect({
      lines,
      children,
      check: yield* lean.services.checks.last(session),
      project: lean.folders.project,
    })
  })
  yield* lean.provide("compaction", { facts })

  // A broken record must not stop the session.
  const harmless = <E, R>(what: string, effect: Effect.Effect<void, E, R>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logWarning(what, { cause }),
      ),
    )

  // The memory reads what is new before the conversation gets shorter; the summary does not wait for it.
  yield* lean.ctx.session
    .hook("compaction", (event) =>
      Effect.suspend(() =>
        lean.settings().memory.triggers.before_compaction
          ? harmless("memory was not read before a summary", lean.services.memoryWriter.flush(event.sessionID)).pipe(
              Effect.forkIn(scope),
              Effect.asVoid,
            )
          : Effect.void,
      ),
    )
    .pipe(Effect.orDie)

  // This runs before each step and again after a summary inside one, so the facts follow the summary at once.
  yield* lean.ctx.session
    .hook("experimental.step", (event) =>
      harmless(
        "the facts were not added after a summary",
        Effect.gen(function* () {
          const messages = yield* lean.ctx.session.context({ sessionID: event.sessionID })
          const summary = messages.findLastIndex((item) => item.type === "compaction" && item.status === "completed")
          if (summary < 0) return
          const done = messages
            .slice(summary + 1)
            .some(
              (item) => item.type === "assistant" || (item.type === "synthetic" && item.metadata?.source === SOURCE),
            )
          if (done) return
          const text = LeanCompactionFacts.render(yield* facts(event.sessionID))
          if (text === undefined) return
          event.messages.push({ text, description: "Facts kept through the summary", metadata: { source: SOURCE } })
        }),
      ),
    )
    .pipe(Effect.orDie)
})
