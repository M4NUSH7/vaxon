export * as LeanLog from "./index.js"

import { randomUUID } from "node:crypto"
import { Effect, PubSub, Semaphore, Stream } from "effect"
import { LeanKeys } from "../keys/index.js"
import type { Lean, Register } from "../lean.js"
import type { LeanLines } from "../lines.js"
import { LeanOrigin } from "../origin.js"
import { LeanRouteTask } from "../router/attach/task.js"
import type { Attempt, CheckResult, Log } from "../services.js"
import { LeanSettings } from "../settings.js"
import { LeanLogRecord } from "./record.js"
import { LeanLogStore, type Store } from "./store.js"

/** The attempt a session is at, and what was known when it began. */
interface Open {
  readonly attempt: Attempt
  /** The last result of the checks before it, which says nothing about it. */
  readonly checked?: CheckResult
}

interface Message {
  readonly text: string
  readonly attached: readonly LeanRouteTask.Attached[]
}

interface File {
  readonly mime: string
  readonly name?: string
  readonly source: { readonly uri?: string }
}

const split = (model: { readonly providerID: string; readonly id: string; readonly variant?: string }) => ({
  model: `${model.providerID}/${model.id}`,
  ...(model.variant && model.variant !== "default" ? { effort: model.variant } : {}),
})

/** Keeps one attempt per try of a task: begun with its first step, completed when the turn ends or the checks judge it. */
function attempts(lean: Lean, store: Store) {
  const open = new Map<string, Open>()
  /** User messages that are not delivered yet, by id. */
  const waiting = new Map<string, Message>()
  /** The last delivered one of each session. */
  const tasks = new Map<string, Message>()

  const save = (id: string, next: Open) => {
    open.set(id, next)
    store.attempt(next.attempt)
  }

  /** What the checks said of this attempt; nothing while they said nothing new. */
  const judged = Effect.fnUntraced(function* (id: string, now: Open) {
    const result = yield* lean.services.checks.last(id)
    if (!result || result === now.checked || result.task !== now.attempt.task) return undefined
    const states = result.runs.map((run) => run.state)
    const failure: Attempt["failure"] = states.includes("failed")
      ? "model"
      : states.includes("timeout")
        ? "timeout"
        : undefined
    return { verdict: result.receipt.verdict, failure }
  })

  const end = Effect.fnUntraced(function* (id: string, otherwise?: Attempt["failure"]) {
    const now = open.get(id)
    if (!now || now.attempt.endedAt !== undefined) return
    const result = yield* judged(id, now)
    const failure = result ? result.failure : otherwise
    save(id, {
      ...now,
      attempt: {
        ...now.attempt,
        endedAt: Date.now(),
        ...(result ? { verdict: result.verdict } : {}),
        ...(failure ? { failure } : {}),
      },
    })
  })

  const pickedBy = Effect.fnUntraced(function* (id: string, agent: string, model: string) {
    const route = yield* lean.services.router.current(id)
    if (route && route.model.split("#")[0] === model) return route.pickedBy
    const file = lean.agentFile(agent)?.model
    return file && file !== "auto" ? "agent_file" : "user"
  })

  const begin = Effect.fnUntraced(function* (id: string, parent: string | undefined, data: any) {
    const { task } = store.current(id)
    const { model, effort } = split(data.model)
    const now = open.get(id)
    const same =
      now &&
      now.attempt.task === task &&
      now.attempt.model === model &&
      now.attempt.effort === effort &&
      now.attempt.agent === data.agent
    // The turn goes on, for example after a question of a hook; a judged or failed attempt is over.
    if (same && !now.attempt.verdict && !now.attempt.failure && !(yield* judged(id, now))) {
      const { endedAt, ...attempt } = now.attempt
      if (endedAt !== undefined) save(id, { ...now, attempt })
      return
    }
    yield* end(id)
    const route = yield* lean.services.router.current(id)
    const message = tasks.get(id)
    const described =
      message && LeanRouteTask.describe({ ...message, agent: data.agent, riskPaths: lean.settings().router.risk_paths })
    const checked = yield* lean.services.checks.last(id)
    save(id, {
      ...(checked ? { checked } : {}),
      attempt: {
        id: `att_${randomUUID()}`,
        session: id,
        task,
        attempt: store.attempts({ session: id }).filter((item) => item.task === task).length + 1,
        agent: data.agent,
        ...(parent ? { parent } : {}),
        taskKind: described?.kind ?? route?.taskKind ?? "feature",
        risk: described?.risk ?? route?.risk ?? "normal",
        model,
        ...(effort ? { effort } : {}),
        pickedBy: yield* pickedBy(id, data.agent, model),
        startedAt: data.started,
        features: Object.entries(LeanSettings.enabled(lean.settings()))
          .filter(([, on]) => on)
          .map(([name]) => name),
      },
    })
  })

  /** Adds what one finished step cost, as its line in the log has it. */
  const add = (id: string, line: string) => {
    const now = open.get(id)
    const step = store.lines(id).find((item) => item.id === line)
    if (!now || step?.kind !== "model" || !step.tokens) return
    const { input, cacheRead, cacheWrite, output } = step.tokens
    const { attempt } = now
    save(id, {
      ...now,
      attempt: {
        ...attempt,
        tokensIn: (attempt.tokensIn ?? 0) + input + cacheRead + cacheWrite,
        tokensCached: (attempt.tokensCached ?? 0) + cacheRead,
        tokensOut: (attempt.tokensOut ?? 0) + output,
        costUsd: (attempt.costUsd ?? 0) + (step.costUsd ?? 0),
        listUsd: (attempt.listUsd ?? 0) + (step.listUsd ?? 0),
      },
    })
  }

  return {
    /** Before the line of the event is written, so that the line of a first step carries the number of its attempt. */
    before: Effect.fnUntraced(function* (event: { readonly type: string; readonly data: any }, state: State) {
      const { type, data } = event
      if (type === "session.step.started") yield* begin(data.sessionID, state.parent, data)
      if (type === "session.inbox.cancelled") waiting.delete(data.inboxID)
      if (type === "session.inbox.delivered") {
        const task = waiting.get(data.inboxID)
        waiting.delete(data.inboxID)
        if (task) tasks.set(data.sessionID, task)
      }
      if (type !== "session.inbox.enqueued" || data.item.type !== "user") return
      const { text, files, metadata } = data.item.payload
      const origin = LeanOrigin.of({ type: "user", metadata, ...(state.parent ? { parentID: state.parent } : {}) })
      if (origin === "checks" || origin === "goal" || origin === "background") return
      const attached = (files ?? []).map((file: File) => ({
        uri: file.source.uri ?? `data:${file.mime}`,
        ...(file.name ? { name: file.name } : {}),
      }))
      waiting.set(data.inboxID, { text, attached })
    }),
    after: Effect.fnUntraced(function* (event: { readonly type: string; readonly data: any }) {
      const { type, data } = event
      if (type === "session.step.ended" || type === "session.step.failed") add(data.sessionID, data.assistantMessageID)
      if (type === "session.execution.succeeded") yield* end(data.sessionID)
      if (type === "session.execution.interrupted") yield* end(data.sessionID, "interrupted")
      if (type === "session.execution.failed")
        yield* end(data.sessionID, data.error.type.startsWith("provider.") ? "provider" : "setup")
    }),
  }
}

type State = Effect.Success<ReturnType<ReturnType<typeof LeanLogRecord.make>["follow"]>>

export const register: Register = (lean) =>
  Effect.gen(function* () {
    const context = yield* Effect.context()
    // Whatever keys.enabled says, no key that stands in the settings may reach a line.
    yield* LeanKeys.configured(lean)
    const warned = new Set<string>()
    const store = LeanLogStore.make({
      folder: yield* LeanLogStore.own(lean),
      // Once per kind of trouble, so that a folder that cannot be written does not fill the tool's own log.
      warn: (message, cause) => {
        if (warned.has(message)) return
        warned.add(message)
        Effect.runForkWith(context)(Effect.logWarning(message, { cause }))
      },
    })
    const lines = yield* PubSub.unbounded<LeanLines.Line>()
    const publish = (line: LeanLines.Line) => PubSub.publish(lines, line).pipe(Effect.asVoid)
    const record = LeanLogRecord.make(lean, store, publish)
    const tries = attempts(lean, store)
    // Events, hooks and other features are taken one after another, so that the order of the lines is the real one.
    const lock = yield* Semaphore.make(1)
    const safely = <E>(effect: Effect.Effect<unknown, E>) =>
      lock
        .withPermit(effect)
        .pipe(Effect.catchCause((cause) => Effect.logWarning("the log missed an action", { cause })))

    const keep = lean.settings().log.keep
    if (keep !== "all") store.expire(keep)

    // Finalizers run last first: the subscriptions below have ended when the sessions are closed.
    yield* Effect.addFinalizer(() => safely(record.close()).pipe(Effect.ensuring(Effect.sync(() => store.close()))))

    yield* lean.ctx.event.subscribe({ types: LeanLogRecord.EVENTS }).pipe(
      Stream.runForEach((event) =>
        safely(
          Effect.gen(function* () {
            const state = yield* record.follow(event.data.sessionID)
            // An attempt that cannot be kept must not cost the line of the action.
            const tried = (effect: Effect.Effect<void>) =>
              effect.pipe(Effect.catchCause((cause) => Effect.logWarning("the log missed an attempt", { cause })))
            yield* tried(tries.before(event, state))
            yield* record.handle(event)
            yield* tried(tries.after(event))
          }),
        ),
      ),
      Effect.catchCause((cause) => Effect.logWarning("the log stopped recording", { cause })),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* lean.changes.pipe(
      Stream.runForEach(() => safely(record.changed())),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* lean.ctx.session.hook("context", (event) => Effect.sync(() => record.context(event)))
    yield* lean.ctx.session.hook("title", (event) => safely(record.title(event.sessionID, event.model)))

    const service: Log = {
      write: (entry) =>
        lock.withPermit(
          Effect.gen(function* () {
            yield* record.follow(entry.session)
            const written = store.write(entry)
            if (written.line) yield* publish(written.line)
            return written.id
          }),
        ),
      attempt: (attempt) =>
        lock.withPermit(record.follow(attempt.session).pipe(Effect.andThen(Effect.sync(() => store.attempt(attempt))))),
      lines: (session, after) => Effect.sync(() => store.lines(session, after)),
      sessions: () => Effect.sync(() => store.sessions()),
      attempts: (filter) => Effect.sync(() => store.attempts(filter)),
      live: Stream.fromPubSub(lines),
      current: (session) => Effect.sync(() => store.current(session)),
    }
    yield* lean.provide("log", service)
  })
