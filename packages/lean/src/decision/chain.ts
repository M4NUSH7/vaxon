export * as LeanChain from "./chain.js"

import type { Context } from "@vaxon/plugin/effect/plugin"
import { Model } from "@vaxon/schema/model"
import { isRecord } from "@vaxon/util/record"
import { Cause, Clock, Duration, Effect, Option } from "effect"
import type { Asked, Entry, Of, Source } from "../lines.js"
import { LeanRouteModels } from "../router/attach/models.js"
import { redact } from "../secrets.js"
import type { Ask, Decisions, Log } from "../services.js"
import type { Settings } from "../settings.js"
import { cleanup } from "./cleanup.js"
import { LeanWording } from "./wording.js"

export interface Dependencies {
  readonly generate: Pick<Context["experimental"]["generate"], "text" | "decisions">
  readonly storage: Pick<Context["storage"], "get" | "set" | "remove" | "scan">
  readonly settings: () => Settings
  readonly log: () => Log
}

/** The settings name no limit for the strong model, and a chat answer takes longer than a decision. */
export const STRONG_SECONDS = 60

export const ANSWER = "decision.answer."
export const LINE = "decision.line."

/** What the engine says about the use of an answer; each field only when the provider reports it. */
interface Reported {
  readonly cost?: number
  readonly tokens?: { readonly input?: number; readonly output?: number }
}

type Used = NonNullable<Of<"decision">["used"]>

interface Answer {
  readonly weights: ReadonlyMap<string, number>
  readonly answeredBy: string
  readonly source: Source
  /** What a stored answer used when it was asked. */
  readonly used?: Used
}

interface Tried {
  readonly asked: Asked
  readonly weights: LeanWording.Weights
  readonly why?: string
  /** Also for an answer that cannot be used: it was paid. */
  readonly used?: Used
}

const reported = ({ cost, tokens }: Reported): Used | undefined =>
  cost === undefined && !tokens
    ? undefined
    : {
        tokens: { input: tokens?.input ?? 0, cacheRead: 0, cacheWrite: 0, output: tokens?.output ?? 0, reasoning: 0 },
        ...(cost === undefined ? {} : { costUsd: cost }),
      }

/** All answers together; without a cost when one of them is not known. */
function total(attempts: readonly Tried[]): Used | undefined {
  const all = attempts.flatMap((attempt) => attempt.used ?? [])
  if (!all.length) return
  const sum = (read: (used: Used) => number) => all.reduce((result, used) => result + read(used), 0)
  return {
    tokens: {
      input: sum((used) => used.tokens.input),
      cacheRead: 0,
      cacheWrite: 0,
      output: sum((used) => used.tokens.output),
      reasoning: 0,
    },
    ...(all.every((used) => used.costUsd !== undefined) ? { costUsd: sum((used) => used.costUsd!) } : {}),
  }
}

const tried = <A>(
  model: string,
  seconds: number,
  call: (ref: Model.Ref) => Effect.Effect<A & Reported, unknown>,
  read: (response: A) => LeanWording.Weights,
): Effect.Effect<Tried> =>
  Effect.gen(function* () {
    const from = yield* Clock.currentTimeMillis
    const found = yield* Effect.suspend(() => call(Model.Ref.parse(model))).pipe(
      Effect.timeoutOption(Duration.seconds(seconds)),
      Effect.map((response) => {
        if (Option.isNone(response)) return { result: "timeout" as const, weights: undefined }
        const weights = read(response.value)
        const used = reported(response.value)
        return { result: weights ? ("ok" as const) : ("invalid" as const), weights, ...(used ? { used } : {}) }
      }),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause as Cause.Cause<never>)
        const error = Cause.squash(cause)
        const why = redact(error instanceof Error ? error.message : String(error))
        return Effect.succeed({ result: "error" as const, weights: undefined, why })
      }),
    )
    const ms = (yield* Clock.currentTimeMillis) - from
    const { result, weights, ...rest } = found
    return { ...rest, weights, asked: { model, ms, result } }
  })

/** A model of the deny list gets no request. */
const refused = (model: string): Tried => ({
  asked: { model, ms: 0, result: "error" },
  weights: undefined,
  why: `${model} is in lean.router.deny`,
})

export function make(dependencies: Dependencies): Decisions {
  const { generate, storage, log } = dependencies
  let started = false

  const sweep = Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) => cleanup(storage, now)),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("old decisions could not be removed", { cause }),
    ),
  )

  /** The strong model answers the same questions as text; the call is written like any other model call. */
  const strong = Effect.fnUntraced(function* (ask: Ask, cleaned: LeanWording.Cleaned, model: string) {
    const at = yield* Clock.currentTimeMillis
    const attempt = yield* tried(
      model,
      STRONG_SECONDS,
      (ref) => generate.text({ model: ref, prompt: LeanWording.prompt(cleaned) }),
      (response) => LeanWording.fromText(response.text, cleaned.questions),
    )
    const [name, effort] = model.split("#")
    yield* log().write({
      ...who(ask),
      kind: "model",
      name: "decision_fallback",
      purpose: "decision_fallback",
      model: name!,
      ...(effort ? { effort } : {}),
      at,
      took: attempt.asked.ms,
      status: attempt.asked.result === "ok" ? "ok" : attempt.asked.result === "timeout" ? "timeout" : "failed",
      ...attempt.used,
      ...(attempt.why ? { error: attempt.why } : {}),
    })
    return attempt
  })

  /** The decision models in their order, then the strong model. */
  const chain = Effect.fnUntraced(function* (ask: Ask, cleaned: LeanWording.Cleaned) {
    const settings = dependencies.settings()
    const attempts: Tried[] = []
    for (const model of settings.decision.chain) {
      if (LeanRouteModels.denied(settings.router.deny, model)) {
        attempts.push(refused(model))
        continue
      }
      const attempt = yield* tried(
        model,
        settings.decision.timeout_seconds,
        (ref) =>
          generate.decisions({
            model: ref,
            input: [{ type: "json", value: cleaned.input as never }],
            questions: LeanWording.predicates(cleaned.questions),
          }),
        (response) => LeanWording.fromAnswers(response.answers, cleaned.questions),
      )
      attempts.push(attempt)
      if (attempt.weights)
        return { attempts, answer: { weights: attempt.weights, answeredBy: model, source: "decision" as const } }
    }
    const model = settings.router.strong
    if (!model) return { attempts, answer: undefined }
    if (LeanRouteModels.denied(settings.router.deny, model))
      return { attempts: [...attempts, refused(model)], answer: undefined }
    const attempt = yield* strong(ask, cleaned, model)
    attempts.push(attempt)
    const answer = attempt.weights && { weights: attempt.weights, answeredBy: model, source: "strong" as const }
    return { attempts, answer }
  })

  const stored = Effect.fnUntraced(function* (cleaned: LeanWording.Cleaned) {
    const value = yield* storage.get(ANSWER + cleaned.hash)
    if (!isRecord(value) || !isRecord(value.weights) || typeof value.answeredBy !== "string") return
    const weights = LeanWording.complete(Object.entries(value.weights), cleaned.questions)
    const used = isRecord(value.used) ? { used: value.used as unknown as Used } : {}
    return weights && { weights, answeredBy: value.answeredBy, source: "replay" as const, ...used }
  })

  const ask: Decisions["ask"] = Effect.fn("LeanDecision.ask")(function* (input) {
    if (!input.questions.length) return
    if (!started) {
      started = true
      yield* Effect.forkDetach(sweep, { startImmediately: true })
    }
    const cleaned = LeanWording.clean(input)
    const at = yield* Clock.currentTimeMillis
    const replayed = dependencies.settings().decision.replay ? yield* stored(cleaned) : undefined
    const { attempts, answer }: { attempts: readonly Tried[]; answer: Answer | undefined } = replayed
      ? { attempts: [], answer: replayed }
      : yield* chain(input, cleaned)
    const all = total(attempts)
    if (answer && answer.source !== "replay")
      yield* storage.set(ANSWER + cleaned.hash, {
        weights: Object.fromEntries(answer.weights),
        answeredBy: answer.answeredBy,
        at,
        ...(all ? { used: all } : {}),
      })

    // The strong model's answer has a line of its own, so it counts here only when it is replayed.
    const used = answer?.source === "strong" ? total(attempts.slice(0, -1)) : (answer?.used ?? all)
    const id = crypto.randomUUID()
    const chosen = answer && input.rule.choose(answer.weights)
    const line: Entry<"decision"> = {
      ...who(input),
      id,
      kind: "decision",
      name: input.point,
      at,
      took: (yield* Clock.currentTimeMillis) - at,
      status: answer ? "ok" : "failed",
      point: input.point,
      question: cleaned.question,
      questionSet: input.questionSet,
      inputHash: cleaned.hash,
      options: [
        ...input.questions.map((question) => ({
          value: question.value,
          weight: answer?.weights.get(question.value) ?? 0,
          ...(question.costUsd === undefined ? {} : { costUsd: question.costUsd }),
          ...(answer ? {} : { excluded: "no model answered" }),
        })),
        ...(input.excluded ?? []).map((option) =>
          option.excluded === undefined ? option : { ...option, excluded: redact(option.excluded) },
        ),
      ],
      attempts: attempts.map((attempt) => attempt.asked),
      answeredBy: answer?.answeredBy ?? "none",
      source: answer?.source ?? "rule",
      rule: input.rule.name,
      chosen: chosen ?? "none",
      outcome: { verdict: "open" },
      ...(used ? { used } : {}),
      ...(answer ? {} : { detail: unanswered(attempts) }),
    }
    yield* log().write(line)
    if (!answer || chosen === undefined) return
    // The outcome comes later, maybe after a restart, and is written as the whole line again.
    if (dependencies.settings().log.enabled) yield* storage.set(LINE + id, JSON.parse(JSON.stringify(line)))
    return {
      id,
      chosen,
      weights: answer.weights,
      inputHash: cleaned.hash,
      attempts: line.attempts,
      answeredBy: answer.answeredBy,
      source: answer.source,
    }
  })

  const outcome: Decisions["outcome"] = Effect.fn("LeanDecision.outcome")(function* (id, result) {
    const line = yield* storage.get(LINE + id)
    if (!isRecord(line)) return
    yield* log().write({
      ...(line as unknown as Entry<"decision">),
      outcome: result.why === undefined ? result : { ...result, why: redact(result.why) },
    })
  })

  return { ask, outcome }
}

const who = (ask: Ask) => ({
  session: ask.session,
  agent: ask.agent,
  ...(ask.parentId === undefined ? {} : { parentId: ask.parentId }),
})

const unanswered = (attempts: readonly Tried[]) =>
  attempts.length
    ? `No model answered: ${attempts
        .map(({ asked, why }) => `${asked.model} ${asked.result}${why ? ` (${why})` : ""}`)
        .join("; ")}`
    : "No model to ask: lean.decision.chain is empty and lean.router.strong is not set"
