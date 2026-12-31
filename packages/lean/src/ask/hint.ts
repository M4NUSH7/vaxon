export * as LeanAskHint from "./hint.js"

import { Agent } from "@vaxon/schema/agent"
import type { Registration } from "@vaxon/plugin/effect/registration"
import type { SessionPrompt } from "@vaxon/plugin/effect/session"
import { Cause, Clock, Effect, Exit, Fiber, Option, Scope } from "effect"
import { LeanAgentRules } from "../agents/rules.js"
import type { Lean } from "../lean.js"
import { LeanOrigin } from "../origin.js"
import { LeanSecrets } from "../secrets.js"
import { INERT, type Fact, type Router } from "../services.js"
import { LeanAskAccess } from "./access.js"

/** As long as the router may take to decide; both run in the same time. */
const LIMIT_MS = 14_000
/** Without a router deciding, the hint alone must not hold the message. */
const NO_ROUTER_LIMIT_MS = 3_000
const MOST = 5
const MOST_WORDS = 6

interface Running {
  readonly message: string
  readonly until: number
  readonly fiber: Fiber.Fiber<string | undefined>
}

interface State {
  /** The router that was there before the search is started; its decision is over when the search starts. */
  readonly before: Router
  /** By session, so that a message that never comes to its end is replaced by the next one. */
  readonly running: Map<string, Running>
}

const states = new WeakMap<Lean, State>()

/** The start of a fact, never more than half of it. */
function about(fact: Fact) {
  const words = LeanSecrets.redact(fact.text)
    .replace(/["[\]]/g, "")
    .split(/\s+/)
    .filter(Boolean)
  return words.slice(0, Math.min(MOST_WORDS, Math.max(1, Math.floor(words.length / 2)))).join(" ")
}

const line = (facts: readonly Fact[]) =>
  `Memory already holds: ${facts.map((fact) => `${fact.id} ${fact.category} "${about(fact)}"`).join(", ")}. Read with ask refs [${facts.map((fact) => fact.id).join(", ")}].`

// [SOT:policy:ask-hint] the one line about facts that a message of the user may get
export const find = Effect.fn("LeanAsk.hint")(function* (
  lean: Lean,
  event: Pick<SessionPrompt, "sessionID" | "metadata">,
  text: string,
) {
  const info = yield* lean.ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.orDie)
  // Not for a subagent and not for what the tool or a schedule sends to a model.
  if (LeanOrigin.of({ type: "user", metadata: event.metadata, parentID: info.parentID }) !== "unknown") return
  const settings = lean.settings()
  const agent = info.agent ?? "build"
  if (agent === settings.memory.agent) return
  // The line names facts and points to ask: not for an agent that lacks either.
  const file = lean.agentFile(agent)
  if (file && !LeanAgentRules.names(file, "ask")) return
  if (!(yield* LeanAskAccess.remembers(lean, { sessionID: event.sessionID, agent: Agent.ID.make(agent) }))) return
  const facts = yield* lean.services.memory.related(text, settings.memory.candidates)
  if (!facts.length) return
  const likely = (weights: ReadonlyMap<string, number>) =>
    facts
      .filter((fact) => (weights.get(fact.id) ?? 0) >= settings.ask.hint)
      .toSorted((left, right) => (weights.get(right.id) ?? 0) - (weights.get(left.id) ?? 0))
      .map((fact) => fact.id)
  const decided = yield* lean.services.decisions.ask({
    point: "memory_read",
    session: event.sessionID,
    agent,
    question: "Which remembered facts settle part of this task?",
    questionSet: "memory_hint/1",
    input: {
      task: LeanSecrets.redact(text),
      facts: facts.map((fact, index) => ({
        number: index + 1,
        text: LeanSecrets.redact(fact.text),
        why: LeanSecrets.redact(fact.why),
        category: fact.category,
      })),
    },
    questions: facts.map((fact, index) => ({ value: fact.id, text: `Fact ${index + 1} settles part of the task.` })),
    rule: {
      name: `named in the message from ${settings.ask.hint}`,
      choose: (weights) => likely(weights).join(",") || "none",
    },
  })
  const ids = decided ? likely(decided.weights) : []
  if (!ids.length) return
  const marked = (yield* lean.services.memory.find({ session: event.sessionID, agent, text, ids })).facts
  const usable = marked.filter((fact) => fact.mark === "use").slice(0, MOST)
  return usable.length ? line(usable) : undefined
})

/** Starts the search for a message and goes on at once; it has to be there before the router. */
export const start = Effect.fn("LeanAsk.startHint")(function* (lean: Lean) {
  const state: State = { before: lean.services.router, running: new Map() }
  states.set(lean, state)
  const scope = yield* Effect.scope
  yield* lean.ctx.session
    .hook(
      "prompt",
      Effect.fnUntraced(function* (event) {
        const settings = lean.settings()
        if (!settings.ask.memory_hint || !settings.memory.enabled) return
        // This router has decided already: a search now would make the message wait a second time.
        if (state.before !== INERT.router && lean.services.router === state.before) return
        const alone = lean.services.router === INERT.router || settings.router.mode === "off"
        const limit = alone ? NO_ROUTER_LIMIT_MS : LIMIT_MS
        const until = (yield* Clock.currentTimeMillis) + limit
        const fiber = yield* find(
          lean,
          { sessionID: event.sessionID, metadata: event.metadata },
          event.prompt.text,
        ).pipe(
          Effect.timeoutOption(limit),
          Effect.map(Option.getOrUndefined),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("the memory hint failed", { cause }).pipe(Effect.as(undefined)),
          ),
          Effect.forkIn(scope, { startImmediately: true }),
        )
        state.running.set(event.sessionID, { message: event.messageID, until, fiber })
      }),
    )
    .pipe(Effect.orDie)
})

/** Adds the line to the end of the message; it has to be there after the router. */
export const finish = Effect.fn("LeanAsk.finishHint")(function* (lean: Lean) {
  const scope = yield* Effect.scope
  const state: { router: Router; hook?: Registration } = { router: lean.services.router }
  const register: Effect.Effect<void> = Effect.suspend(() =>
    lean.ctx.session.hook("prompt", handle).pipe(
      Effect.orDie,
      Scope.provide(scope),
      Effect.map((hook) => void (state.hook = hook)),
    ),
  )
  const handle = Effect.fnUntraced(function* (event: SessionPrompt) {
    const running = states.get(lean)?.running
    const item = running?.get(event.sessionID)
    if (!running || item?.message !== event.messageID) return
    running.delete(event.sessionID)
    // A router that came later decides after this: no waiting now, and the place behind it from the next message on.
    const router = lean.services.router
    const last = router === INERT.router || router === state.router
    if (!last) {
      state.router = router
      yield* state.hook?.dispose ?? Effect.void
      yield* register
    }
    const left = last ? item.until - (yield* Clock.currentTimeMillis) : 0
    const exit =
      item.fiber.pollUnsafe() ??
      (left > 0 ? Option.getOrUndefined(yield* Fiber.await(item.fiber).pipe(Effect.timeoutOption(left))) : undefined)
    if (!exit) return yield* Effect.forkIn(Fiber.interrupt(item.fiber), scope).pipe(Effect.asVoid)
    if (Exit.isSuccess(exit) && exit.value) event.prompt.text += `\n\n${exit.value}`
  })
  yield* register
})
