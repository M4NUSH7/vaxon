export * as LeanRuntime from "./runtime.js"

import type { Context } from "@vaxon/plugin/effect/plugin"
import { Cause, Deferred, Effect, Exit, Option, PubSub, Schema, Scope, Semaphore, Stream } from "effect"
import type { AgentFile } from "./agent-file.js"
import { ALL, type Entry } from "./features.js"
import type { Folders, Host, Lean } from "./lean.js"
import { LeanMarks } from "./marks.js"
import { add } from "./pages.js"
import { LeanPick } from "./pick.js"
import { LeanRpc } from "./rpc.js"
import { INERT, type Environment, type Services } from "./services.js"
import { anyEnabled, check, DEFAULTS, enabled, repair, resolve, type Settings, type Source } from "./settings.js"

/** A program that may not start, because it could see keys that have to be removed. */
export class NotCleanedError extends Schema.TaggedError<NotCleanedError>()("Lean.NotCleanedError", {
  message: Schema.String,
}) {}

export const notCleaned = (why: string) =>
  new NotCleanedError({
    message: `Not started, because its environment may hold keys that lean.keys.enabled removes: ${why}`,
  })

export interface Options {
  readonly folders: Folders
  /** The settings files, lowest priority first. */
  readonly sources: Effect.Effect<readonly Source[]>
  /** Writes one checked setting to a file. */
  readonly write: (target: Source["scope"], path: readonly string[], value: unknown) => Effect.Effect<void, unknown>
  readonly features?: readonly Entry[]
}

export interface Runtime {
  readonly settings: () => Settings
  readonly problems: () => readonly string[]
  /** Reads the settings files again. */
  readonly refresh: Effect.Effect<void>
  /** Whether keys are removed. Fails while a settings file of the user is unreadable and nobody can know. */
  readonly removing: Effect.Effect<boolean, NotCleanedError>
  /** Removes what a started program may not see. Without the switch the environment stays as it is. */
  readonly environment: (
    target: "shell" | "terminal" | "mcp" | "check" | "git",
    env: Environment,
  ) => Effect.Effect<Environment, NotCleanedError>
  /** Keeps the model a message was sent with as picked by hand, before the message is routed. It never fails. */
  readonly pick: (session: string, header: string) => Effect.Effect<void>
  /** The agent files in force, and what was refused in the others. */
  readonly agentFiles: (files: ReadonlyMap<string, AgentFile>, problems: readonly string[]) => Effect.Effect<void>
  /** Registers the features of one stage and follows the switches until the scope ends. */
  readonly run: (stage: Entry["stage"], ctx: Context, host: Host) => Effect.Effect<void, never, Scope.Scope>
}

/** One per open project folder. */
export const make = Effect.fn("LeanRuntime.make")(function* (options: Options) {
  const changes = yield* PubSub.unbounded<Settings>()
  const first = yield* Deferred.make<void>()
  const state = {
    settings: DEFAULTS,
    problems: [] as readonly string[],
    good: undefined as Settings | undefined,
    files: new Map() as ReadonlyMap<string, Source>,
    lost: [] as readonly Source[],
    services: { ...INERT } as { -readonly [Name in keyof Services]: Services[Name] },
    agents: new Map() as ReadonlyMap<string, AgentFile>,
    agentProblems: [] as readonly string[],
    picked: ((): Effect.Effect<string | undefined> => Effect.succeed(undefined)) as Lean["picked"],
    keep: ((): Effect.Effect<void> => Effect.die("the project did not finish loading")) as Keep,
    /** Picks that are not stored yet or could not be stored; they count like the others. */
    unstored: new Map<string, string>(),
  }
  const marks = LeanMarks.make(() => state.settings.log.enabled)
  const allProblems = () => [...state.problems, ...state.agentProblems]
  const lock = Semaphore.makeUnsafe(1)
  const refresh = lock.withPermit(
    Effect.gen(function* () {
      const before = JSON.stringify([state.settings, state.problems])
      const repaired = repair(yield* options.sources, state.files)
      const next = resolve(repaired.sources, state.good)
      const problems = [...repaired.problems, ...next.problems]
      for (const problem of problems)
        if (!state.problems.includes(problem)) yield* Effect.logWarning("setting refused", { problem })
      state.settings = next.settings
      state.problems = problems
      state.files = repaired.good
      state.lost = repaired.lost
      state.good = next.settings
      if (JSON.stringify([state.settings, state.problems]) !== before) yield* PubSub.publish(changes, next.settings)
    }),
  )
  yield* refresh

  const provide: Lean["provide"] = (name, service) =>
    Effect.acquireRelease(
      Effect.sync(() => void (state.services[name] = service)),
      () =>
        Effect.sync(() => {
          if (state.services[name] === service) state.services[name] = INERT[name]
        }),
    )
  const writeSetting: Lean["writeSetting"] = Effect.fn("LeanRuntime.writeSetting")(function* (target, path, value) {
    const problems = check(repair(yield* options.sources, state.files).sources, target, path, value)
    if (problems.length) return problems
    return yield* options.write(target, path, value).pipe(
      Effect.andThen(refresh),
      Effect.as<readonly string[]>([]),
      Effect.catch((error) => Effect.succeed([`The settings file could not be written: ${String(error)}`])),
    )
  })

  const removing: Runtime["removing"] = Effect.suspend(() =>
    state.lost.length
      ? Effect.fail(
          notCleaned(
            `${state.lost.map((source) => source.path).join(", ")} cannot be read as settings. Repair this file`,
          ),
        )
      : Effect.succeed(state.settings.keys.enabled),
  )
  const environment: Runtime["environment"] = Effect.fn("LeanRuntime.environment")(function* (target, env) {
    if (!(yield* removing)) return env
    // Nothing may start with keys in it because the part that removes them was not there yet.
    yield* Deferred.await(first).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () => Effect.fail(notCleaned("the project did not finish loading")),
      }),
    )
    // The part starts a moment after its switch goes on. One that never comes could not start.
    yield* Effect.gen(function* () {
      while (state.settings.keys.enabled && state.services.keys === INERT.keys) yield* Effect.sleep("10 millis")
    }).pipe(
      Effect.timeoutOrElse({
        duration: "2 seconds",
        orElse: () => Effect.fail(notCleaned("the key removal could not start, see the log")),
      }),
    )
    if (!(yield* removing)) return env
    const cleaned = yield* Effect.try({
      try: () => state.services.keys.clean(target, env),
      // Only the kind of the error: its text could hold a value.
      catch: (error) => notCleaned(`the key removal failed (${error instanceof Error ? error.name : "unknown error"})`),
    })
    // A terminal would show a variable without a value as the text "undefined".
    return Object.fromEntries(Object.entries(cleaned).filter(([, value]) => value !== undefined))
  })

  const pick: Runtime["pick"] = Effect.fn("LeanRuntime.pick")(function* (session, header) {
    if (state.settings.router.mode === "off") return
    const model = Option.getOrUndefined(LeanPick.read(header))
    if (model === undefined) return yield* Effect.logWarning("picked model refused", { session, header })
    state.unstored.set(session, model)
    yield* state.keep(session, model).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (state.unstored.get(session) === model) state.unstored.delete(session)
        }),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("picked model could not be stored", { session, cause }),
      ),
    )
  })

  const run: Runtime["run"] = Effect.fn("LeanRuntime.run")(function* (stage, ctx, host) {
    const lean: Lean = {
      ctx,
      host,
      folders: options.folders,
      settings: () => state.settings,
      changes: Stream.fromPubSub(changes),
      services: state.services,
      provide,
      agentFile: (agent) => state.agents.get(agent),
      environment,
      picked: (session) =>
        Effect.suspend(() => {
          const model = state.unstored.get(session)
          return model === undefined ? state.picked(session) : Effect.succeed(model)
        }),
      typed: (session, message) => marks.take(ctx, session, message),
      writeSetting,
    }
    const running = new Map<Entry, Scope.Closeable>()
    const stop = Effect.fnUntraced(function* (feature: Entry, scope: Scope.Closeable) {
      running.delete(feature)
      yield* Scope.close(scope, Exit.void)
    })
    const sync = Effect.gen(function* () {
      const on = enabled(state.settings)
      for (const feature of (options.features ?? ALL).filter((item) => item.stage === stage)) {
        const scope = running.get(feature)
        if (scope && !on[feature.switch]) yield* stop(feature, scope)
        if (scope || !on[feature.switch]) continue
        const next = yield* Scope.make()
        running.set(feature, next)
        if (feature.switch === "observability") yield* add(options.folders.project, lean).pipe(Scope.provide(next))
        yield* Effect.suspend(() => feature.register(lean)).pipe(
          Scope.provide(next),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logError("a feature could not start", { feature: feature.folder, cause }).pipe(
                  Effect.andThen(stop(feature, next)),
                ),
          ),
        )
      }
    })
    yield* Effect.addFinalizer(() =>
      Effect.forEach([...running].toReversed(), ([feature, scope]) => stop(feature, scope), { discard: true }),
    )
    const updates = yield* PubSub.subscribe(changes)
    if (stage === "last") yield* serve(ctx, state, allProblems, changes, writeSetting, marks)
    yield* sync
    yield* Stream.fromSubscription(updates).pipe(
      Stream.runForEach(() => sync),
      Effect.forkScoped({ startImmediately: true }),
    )
    if (stage === "first") yield* Deferred.succeed(first, undefined)
  })

  return {
    settings: () => state.settings,
    problems: allProblems,
    refresh,
    removing,
    environment,
    pick,
    agentFiles: Effect.fn("LeanRuntime.agentFiles")(function* (files, problems) {
      const news = problems.filter((problem) => !state.agentProblems.includes(problem))
      const changed = news.length > 0 || problems.length !== state.agentProblems.length
      state.agents = files
      state.agentProblems = problems
      yield* Effect.forEach(news, (problem) => Effect.logWarning("agent file refused", { problem }), { discard: true })
      if (changed) yield* PubSub.publish(changes, state.settings)
    }),
    run,
  } satisfies Runtime
})

/** Key of a model picked by hand, by session. It outlives a restart, or the router would replace the pick. */
const PICKED = "picked:"

type Keep = (session: string, model: string) => Effect.Effect<void>

/** What is there with every switch off: the settings themselves, so that a switch can be turned on. */
const serve = Effect.fnUntraced(function* (
  ctx: Context,
  state: {
    readonly settings: Settings
    readonly services: Services
    readonly unstored: Map<string, string>
    picked: Lean["picked"]
    keep: Keep
  },
  problems: () => readonly string[],
  changes: PubSub.PubSub<Settings>,
  writeSetting: Lean["writeSetting"],
  marks: LeanMarks.Marks,
) {
  state.picked = (session) =>
    ctx.storage.get(PICKED + session).pipe(Effect.map((model) => (typeof model === "string" ? model : undefined)))
  state.keep = (session, model) => ctx.storage.set(PICKED + session, model)
  yield* ctx.event.subscribe({ types: ["session.deleted"] }).pipe(
    Stream.tap((event) =>
      Effect.sync(() => {
        marks.forget(event.data.sessionID)
        state.unstored.delete(event.data.sessionID)
      }),
    ),
    Stream.runForEach((event) => ctx.storage.remove(PICKED + event.data.sessionID)),
    Effect.forkScoped({ startImmediately: true }),
  )
  const rpc = yield* ctx.rpc
    .register(LeanRpc.Definition, {
      settings: () => Effect.sync(() => ({ settings: state.settings, problems: problems() })),
      set: (input) =>
        writeSetting(input.target, input.path, input.value).pipe(Effect.map((problems) => ({ problems }))),
      typed: (input) => Effect.sync(() => (marks.add(input), {})),
      status: Effect.fnUntraced(function* (input) {
        const services = state.services
        return {
          route: (input.sessionID && (yield* services.router.current(input.sessionID))) || null,
          receipt: (input.sessionID && (yield* services.checks.last(input.sessionID))?.receipt) || null,
          memory: yield* services.memory.state(),
          spentUsd: yield* services.limits.project(),
        }
      }),
    })
    .pipe(Effect.orDie)
  // A decision model makes the engine offer `classify` to the main model; it is for the features only.
  yield* ctx.tool
    .transform((editor) => {
      if (anyEnabled(state.settings)) editor.remove("classify")
    })
    .pipe(Effect.orDie)
  const updates = yield* PubSub.subscribe(changes)
  yield* Stream.fromSubscription(updates).pipe(
    Stream.runForEach(() =>
      ctx.tool.reload().pipe(
        Effect.andThen(rpc.events.emit("changed", {})),
        Effect.catchCause((cause) => Effect.logWarning("failed to announce changed settings", { cause })),
      ),
    ),
    Effect.forkScoped({ startImmediately: true }),
  )
})
