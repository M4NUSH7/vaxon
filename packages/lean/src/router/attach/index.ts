export * as LeanRouter from "./index.js"

import { Effect, Stream } from "effect"
import type { Register } from "../../lean.js"
import { LeanRouteAttach } from "./router.js"

export const register: Register = Effect.fnUntraced(function* (lean) {
  const settings = lean.settings()
  if (!settings.log.enabled && !settings.limits.enabled)
    yield* Effect.logWarning(
      "lean.budget.per_project: nothing counts what is spent while lean.log.enabled and lean.limits.enabled are off",
    )
  const router = LeanRouteAttach.make(lean)
  yield* lean.ctx.session.hook("prompt", router.prompt).pipe(Effect.orDie)
  yield* lean.ctx.session.hook("experimental.model.resolve", router.resolve).pipe(Effect.orDie)
  yield* lean.ctx.session
    .hook("fork", (event) =>
      router.report(router.fork(event.sessionID), "the router could not carry its model into a fork"),
    )
    .pipe(Effect.orDie)
  yield* lean.provide("router", {
    current: router.current,
    escalate: (session, note) =>
      router
        .escalate(session, note)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("the router could not escalate", { cause }).pipe(Effect.as(false)),
          ),
        ),
  })
  yield* lean.ctx.event
    .subscribe({
      types: [
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.deleted",
      ],
    })
    .pipe(
      Stream.runForEach((event) =>
        router.report(
          event.type === "session.deleted"
            ? router.forget(event.data.sessionID)
            : event.type === "session.execution.failed"
              ? router
                  .report(router.refusal(event.data.sessionID, event.data.error), "the router could not keep a refusal")
                  .pipe(Effect.andThen(router.finished(event.data.sessionID)))
              : router.finished(event.data.sessionID),
          "the router could not keep a result",
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
})

/** The limits, and with them the look at the project budget while the router is off. */
export const budgeted = (limits: Register): Register =>
  Effect.fnUntraced(function* (lean) {
    yield* limits(lean)
    const router = LeanRouteAttach.make(lean)
    yield* lean.ctx.session.hook("prompt", (event) => router.budgetOnly(event).pipe(Effect.orDie)).pipe(Effect.orDie)
  })
