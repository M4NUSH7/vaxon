export * as LeanMemoryAgent from "./index.js"

import { Cause, Clock, Effect, Stream } from "effect"
import type { Lean, Register } from "../../lean.js"
import { SYSTEM } from "./prompt.js"
import { make as makeSession } from "./session.js"
import { add } from "./tool.js"
import { make as makeWriter } from "./writer.js"

export const register: Register = Effect.fnUntraced(function* (lean) {
  const sessions = makeSession(lean)
  const writer = yield* makeWriter(lean, sessions)
  /** Sessions that worked since the last look by time, and whether they still do. */
  const active = new Map<string, boolean>()
  const triggers = () => lean.settings().memory.triggers

  yield* lean.provide("memoryWriter", { flush: (session) => writer.request(session, true) })
  yield* agent(lean)
  yield* add(lean).pipe(Effect.orDie)

  yield* lean.ctx.event
    .subscribe({
      types: [
        "session.execution.started",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.compaction.started",
        "session.deleted",
      ],
    })
    .pipe(
      Stream.runForEach((event) => {
        const session = event.data.sessionID
        if (event.type === "session.deleted")
          return Effect.sync(() => {
            active.delete(session)
            sessions.forget(session)
            writer.forget(session)
          })
        // A compaction goes on while the log is read: nothing it removes is taken from the log.
        if (event.type === "session.compaction.started")
          return triggers().before_compaction ? writer.request(session, true) : Effect.void
        const running = event.type === "session.execution.started"
        active.set(session, running)
        return !running && triggers().turn_end ? writer.request(session, false) : Effect.void
      }),
      logged("the memory agent no longer follows the sessions"),
      Effect.forkScoped({ startImmediately: true }),
    )

  yield* Effect.gen(function* () {
    let last = yield* Clock.currentTimeMillis
    while (true) {
      // At most a minute, so that a changed setting counts soon.
      yield* Effect.sleep(`${Math.min(triggers().every_minutes || 1, 1)} minutes`)
      const now = yield* Clock.currentTimeMillis
      const every = triggers().every_minutes * 60_000
      if (!every || now - last < every) continue
      last = now
      for (const [session, running] of [...active]) {
        yield* writer.request(session, false)
        if (!running) active.delete(session)
      }
    }
  }).pipe(logged("the memory agent no longer reads by time"), Effect.forkScoped)
})

const logged =
  (message: string) =>
  <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause as Cause.Cause<never>)
          : Effect.logError(message, { cause }),
      ),
    )

/** Puts the agent in place when no agent file describes it, and follows its name in the settings. */
const agent = Effect.fnUntraced(function* (lean: Lean) {
  const state = { name: lean.settings().memory.agent }
  yield* lean.ctx.agent
    .transform((editor) => {
      state.name = lean.settings().memory.agent
      if (editor.get(state.name)) return
      editor.update(state.name, (info) => {
        info.description = "Reads the session log and proposes facts."
        info.mode = "subagent"
        info.hidden = true
        info.system = SYSTEM
        info.permissions.push({ action: "*", resource: "*", effect: "deny" })
      })
    })
    .pipe(Effect.orDie)
  yield* lean.changes.pipe(
    Stream.filter((settings) => settings.memory.agent !== state.name),
    Stream.runForEach(() => lean.ctx.agent.reload()),
    Effect.forkScoped({ startImmediately: true }),
  )
})
