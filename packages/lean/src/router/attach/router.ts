export * as LeanRouteAttach from "./router.js"

import { createHash } from "node:crypto"
import { Agent } from "@vaxon/schema/agent"
import { Model } from "@vaxon/schema/model"
import { Session } from "@vaxon/schema/session"
import type { SessionModelResolve, SessionPrompt } from "@vaxon/plugin/effect/session"
import { Cause, Clock, DateTime, Effect } from "effect"
import type { Lean } from "../../lean.js"
import { LeanLines } from "../../lines.js"
import { LeanOrigin } from "../../origin.js"
import { LeanPick } from "../../pick.js"
import { LeanSecrets } from "../../secrets.js"
import type { ChoiceInput, Route, Router } from "../../services.js"
import { LeanRouteModels } from "./models.js"
import { LeanRouteTask } from "./task.js"

/** The whole prompt hook may take 15 seconds: this much to decide, the rest to fall back. */
const DECIDE = "14 seconds"
const FALL_BACK = "1 second"
/** Less than the fallback may take, so that there is time left to log that it failed. */
const SWITCH = "800 millis"

/** How long the log may take to complete the attempt of a turn that has ended. */
const COMPLETE = 2_000
const LOOK = 50

const KEY = "router:"
/** Attempts already given to the scores; apart from the rest, because it is written while messages come in. */
const LEARNED = "router-learned:"
/** Until when a subscription that refused is left out, by provider. */
const REFUSED = "router-refused:"
/** What a provider answers when a subscription or its quota takes no more. */
const REFUSALS = ["provider.rate-limit", "provider.quota"]
/** How many of the models that were left out are named. */
const NAMED = 5

/** What the router remembers of a session, also after a restart. */
interface Memory {
  readonly route?: Route
  /** The model the router set itself. */
  readonly set?: string
  /** The last model of the session that the router did not set. */
  readonly base?: string
  /** Subscriptions that refused in this session without a time to try again. */
  readonly refused?: readonly string[]
}

/** Why a message must not go on until the user has said so. */
interface Stop {
  readonly why: string
  readonly limit: "per_task" | "per_project"
  readonly current: string
}

interface Turn {
  readonly session: Session.ID
  readonly agent: string
  readonly parentId?: string
  readonly model?: string
}

/** What is known of a message so far, for the case that the router fails. */
interface Seen {
  turn?: Turn
  entitled?: boolean
  /** Set while the strong model is known to cost more than the budget leaves. */
  tooDear?: Stop
}

/** The questions beside those about the models; a model name has a slash, so none of these is one. */
const RISKY = "risk"
const KIND = "kind:"
const ABOUT_THE_TASK = [
  {
    value: RISKY,
    text: "Does this task touch sign-in, access rights, encryption, payment, personal data, secrets or stored data?",
  },
  ...LeanLines.TaskKind.literals.map((kind) => ({ value: KIND + kind, text: `Is this a task of the kind "${kind}"?` })),
]

/** More likely yes than no; an even chance says nothing. */
const likely = (weight: number | undefined) => weight !== undefined && weight > 0.5 && weight <= 1

const kindOf = (weights: ReadonlyMap<string, number>) =>
  LeanLines.TaskKind.literals
    .filter((kind) => likely(weights.get(KIND + kind)))
    .toSorted((a, b) => weights.get(KIND + b)! - weights.get(KIND + a)!)[0]

/** Whether a turn runs now: the end of the last one is older than the start of the newest. */
const isRunning = (time: Session.Info["time"]) =>
  time.busy !== undefined &&
  (time.idle === undefined || DateTime.toEpochMillis(time.busy) > DateTime.toEpochMillis(time.idle))

export function make(lean: Lean) {
  const session = lean.ctx.session
  const storage = lean.ctx.storage

  const read = (id: string) => storage.get(KEY + id).pipe(Effect.map((value) => (value ?? {}) as unknown as Memory))
  const write = (id: string, memory: Memory) => storage.set(KEY + id, JSON.parse(JSON.stringify(memory)))

  const available = () =>
    lean.ctx.model.list().pipe(
      Effect.map((result) => result.data),
      Effect.orDie,
    )

  const spent = Effect.gen(function* () {
    const logged = (yield* lean.services.log.sessions()).reduce((sum, item) => sum + item.costUsd, 0)
    return Math.max(yield* lean.services.limits.project(), logged)
  })

  const report = (effect: Effect.Effect<unknown, unknown>, what: string) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logWarning(what, { cause }),
      ),
      Effect.asVoid,
    )

  /** One decision line for a choice that no decision model made. */
  const note = (turn: Turn, chosen: string, rule: string, why: string, status: "ok" | "failed" = "ok") =>
    report(
      lean.services.log.write({
        kind: "decision",
        session: turn.session,
        agent: turn.agent,
        ...(turn.parentId ? { parentId: turn.parentId } : {}),
        name: "router",
        detail: why,
        status,
        point: turn.parentId ? "subagent" : "route",
        question: "Which model does this task?",
        questionSet: "route-1",
        inputHash: createHash("sha256").update(`${turn.session}\n${rule}\n${why}`).digest("hex"),
        options: [],
        attempts: [],
        answeredBy: "router",
        source: "rule",
        rule,
        chosen,
        outcome: { verdict: "open" },
      }),
      "the router could not log its choice",
    )

  const remember = Effect.fnUntraced(function* (turn: Turn, route: Omit<Route, "session" | "at">) {
    const memory = yield* read(turn.session)
    const at = yield* Clock.currentTimeMillis
    yield* write(turn.session, { ...memory, route: { ...route, session: turn.session, at } })
  })

  /**
   * Sets the model of a session and answers true. It fails for a model that is not connected. A model picked by hand
   * since the message came in stays: then it changes nothing and answers false.
   */
  const set = Effect.fnUntraced(function* (turn: Turn, name: string) {
    if (!LeanRouteModels.find(yield* available(), name)) return yield* Effect.die(new Error(`${name} is not connected`))
    if (yield* lean.picked(turn.session)) return false
    yield* session.switchModel({ sessionID: turn.session, model: Model.Ref.parse(name) }).pipe(Effect.orDie)
    const memory = yield* read(turn.session)
    yield* write(turn.session, {
      ...memory,
      set: name,
      base: memory.set && turn.model === memory.set ? memory.base : turn.model,
    })
    return true
  })

  /** The same for a model the router chose, which must not be a denied one. */
  const switchTo = (turn: Turn, name: string) =>
    LeanRouteModels.denied(lean.settings().router.deny, name)
      ? Effect.die(new Error(`${name} is in lean.router.deny`))
      : set(turn, name)

  /** Whether the agent's own list, if it has one, names this model. */
  const onList = (agent: string, name: string) => {
    const list = lean.agentFile(agent)?.allowed_models
    return !list || LeanRouteModels.listed(list, name)
  }

  /** The model the agent's own file or settings fix, which nothing may replace. */
  const agentModel = Effect.fnUntraced(function* (agent: string) {
    const file = lean.agentFile(agent)?.model
    if (file && file !== "auto") return file
    const info = (yield* lean.ctx.agent.list().pipe(Effect.orDie)).data.find((item) => item.id === agent)
    return info?.model ? LeanPick.name(info.model) : undefined
  })

  /** What the conversation holds now and on which model. */
  const conversation = Effect.fnUntraced(function* (id: Session.ID) {
    const last = (yield* session.context({ sessionID: id }).pipe(Effect.orDie)).findLast(
      (message) => message.type === "assistant" && message.tokens !== undefined,
    )
    if (last?.type !== "assistant" || !last.tokens) return { tokens: 0 }
    const { input, output, reasoning, cache } = last.tokens
    return { tokens: input + output + reasoning + cache.read + cache.write, model: LeanPick.name(last.model) }
  })

  /** The windows of the host, and a full one for each subscription that refused and is not to be tried yet. */
  const allowances = Effect.fnUntraced(function* (id: string) {
    const windows = yield* lean.host.allowances()
    const now = yield* Clock.currentTimeMillis
    const here = (yield* read(id)).refused ?? []
    const closed = yield* Effect.filter([...new Set(windows.map((window) => window.providerID))], (provider) =>
      storage
        .get(REFUSED + provider)
        .pipe(Effect.map((until) => here.includes(provider) || (typeof until === "number" && until > now))),
    )
    return [
      ...windows,
      ...closed.flatMap((providerID) =>
        windows
          .filter((window) => window.providerID === providerID)
          .slice(0, 1)
          .map((window) => ({ ...window, used: 1 })),
      ),
    ]
  })

  /** Learns from a refusal: the subscription waits for the time given, or for the rest of this session. */
  const refusal = Effect.fn("LeanRouter.refusal")(function* (
    id: string,
    error: { readonly type: string; readonly retryAfterMs?: number },
  ) {
    if (!REFUSALS.includes(error.type)) return
    const sessionID = Session.ID.make(id)
    const last = (yield* session.context({ sessionID }).pipe(Effect.orDie)).findLast(
      (message) => message.type === "assistant",
    )
    const model = last?.type === "assistant" ? last.model : (yield* session.get({ sessionID }).pipe(Effect.orDie)).model
    if (!model) return
    const provider: string = model.providerID
    if (!(yield* lean.host.allowances()).some((window) => window.providerID === provider)) return
    if (error.retryAfterMs !== undefined)
      return yield* storage.set(REFUSED + provider, (yield* Clock.currentTimeMillis) + error.retryAfterMs)
    const memory = yield* read(id)
    yield* write(id, { ...memory, refused: [...new Set([...(memory.refused ?? []), provider])] })
  })

  /** Set when the budget of the project is used up, so that the message needs the user's word. */
  const overBudget = Effect.fnUntraced(function* (turn: Turn) {
    const { router, budget, limits } = lean.settings()
    // Watching alone stops nothing; the limits do, whatever the router's mode is.
    if (!limits.enabled && (router.mode === "off" || router.mode === "log")) return undefined
    if (budget.per_project - (yield* spent) > 0) return undefined
    const standard = turn.model ? undefined : (yield* lean.ctx.model.default()).data
    return {
      why: `the project budget of $${budget.per_project} is used up`,
      limit: "per_project",
      current: turn.model ?? (standard ? `${standard.providerID}/${standard.id}` : "its own model"),
    } satisfies Stop
  })

  /** Why a model that was named for a call, not picked by the user, may not be used; nothing when it may. */
  const refused = Effect.fnUntraced(function* (id: string, agent: string, name: string, context: number) {
    const { router, budget } = lean.settings()
    if (LeanRouteModels.denied(router.deny, name)) return `${name} is in lean.router.deny`
    if (router.allowed && !LeanRouteModels.listed(router.allowed, name)) return `${name} is not in lean.router.allowed`
    if (!onList(agent, name)) return `${name} is not on the list of the agent ${agent}`
    const left = budget.per_project - (yield* spent)
    const price = LeanRouteModels.candidate(yield* available(), name, context, yield* allowances(id)).costUsd
    if (left <= 0 || (price !== undefined && price >= left))
      return `one try of ${name} costs more than the project budget of $${budget.per_project} leaves`
    if (price === undefined && name !== router.strong)
      return `the price of ${name} is not known, so it cannot be held to the budget`
    if (price !== undefined && price > budget.per_task)
      return `one try of ${name} costs more than the task budget of $${budget.per_task}`
    return undefined
  })

  /**
   * The router's own choice for a message it is entitled to route. A returned stop needs the user's word first. With
   * `keep` the session stays on its model, and only the budget of the project is looked at.
   */
  const choose = Effect.fnUntraced(function* (turn: Turn, event: SessionPrompt, keep: boolean, seen: Seen) {
    const settings = lean.settings()
    const router = settings.router
    const file = lean.agentFile(turn.agent)
    let task = LeanRouteTask.describe({
      text: event.prompt.text,
      agent: turn.agent,
      attached: event.prompt.files ?? [],
      riskPaths: router.risk_paths,
    })
    const standard = turn.model ? undefined : (yield* lean.ctx.model.default()).data
    const currentName = turn.model ?? (standard ? `${standard.providerID}/${standard.id}` : "its own model")
    const log = router.mode === "log"
    const stopped = yield* overBudget(turn)
    if (stopped) return stopped
    if (keep) return undefined
    const leftInProject = settings.budget.per_project - (yield* spent)
    let leftOut: string | undefined

    const apply = Effect.fnUntraced(function* (
      name: string,
      why: string,
      pickedBy: Route["pickedBy"],
      decisionId?: string,
    ) {
      if (!log && !(yield* switchTo(turn, name))) return
      yield* remember(turn, {
        model: name,
        pickedBy,
        why,
        taskKind: task.kind,
        risk: task.risk,
        ...(decisionId ? { decisionId } : {}),
        ...(leftOut ? { leftOut } : {}),
      })
    })

    /** Sets the chosen model; when the agent's list does not name it, the first allowed option or nothing. */
    const settle = Effect.fnUntraced(function* (choice: {
      readonly model: string
      readonly why: string
      readonly pickedBy: Route["pickedBy"]
      /** Names the rule in the log; missing when the decision is already in it. */
      readonly rule?: string
      readonly decisionId?: string
      readonly instead: Effect.Effect<string | undefined>
    }) {
      if (onList(turn.agent, choice.model)) {
        if (choice.rule) yield* note(turn, choice.model, choice.rule, choice.why)
        return yield* apply(choice.model, choice.why, choice.pickedBy, choice.decisionId)
      }
      const why = `${choice.why}; ${choice.model} is not on the agent's list`
      const next = yield* choice.instead
      yield* note(turn, next ?? currentName, "list", why, next ? "ok" : "failed")
      if (next) yield* apply(next, why, "router")
    })
    const firstListed = available().pipe(
      Effect.map((models) =>
        file?.allowed_models?.find(
          (name) => LeanRouteModels.find(models, name) && !LeanRouteModels.denied(router.deny, name),
        ),
      ),
    )

    const fixed = router.fixed[task.kind]
    if (fixed) {
      const why = `fixed choice for ${task.kind}`
      yield* settle({ model: fixed, why, pickedBy: "fixed", rule: "fixed", instead: firstListed })
      return undefined
    }
    if (router.mode === "fixed") {
      if (task.risk === "high" && router.strong) {
        const why = "a task with a risk goes to the strong model"
        yield* settle({ model: router.strong, why, pickedBy: "risk", rule: "risk", instead: firstListed })
        return undefined
      }
      // Nothing is written for this kind, so the session goes back to its own model.
      const memory = yield* read(turn.session)
      if (!memory.set || turn.model !== memory.set) return undefined
      const first = memory.base ? undefined : (yield* lean.ctx.model.default()).data
      const back = memory.base ?? (first ? `${first.providerID}/${first.id}` : memory.set)
      if (back !== memory.set) yield* set(turn, back)
      return undefined
    }
    if (!router.strong) return undefined
    const strong = router.strong

    const models = yield* available()
    const talk = yield* conversation(turn.session)
    const context = talk.tokens + Math.ceil(event.prompt.text.length / 4)
    const windows = yield* allowances(turn.session)
    const running = talk.tokens ? (turn.model ?? talk.model) : undefined
    const allowed = file?.allowed_models ?? router.allowed
    const candidates = yield* Effect.forEach(
      [...new Set([...LeanRouteModels.names(models, allowed), strong])],
      Effect.fnUntraced(function* (name) {
        const score = yield* lean.services.scores.get(name, task.kind)
        const info = LeanRouteModels.find(models, name)
        return {
          ...LeanRouteModels.candidate(models, name, context, windows),
          ...(score ? { score: score.value } : {}),
          ...(running && info ? { switchUsd: LeanRouteModels.rewrite(info, talk.tokens) } : {}),
        }
      }),
    )
    leftOut = yield* without(
      // Never the strong model at any effort: it is what the others are left out for.
      candidates.filter(
        (item) => item.name.split("#")[0] !== strong.split("#")[0] && !LeanRouteModels.denied(router.deny, item.name),
      ),
      !allowed,
    )
    const strongInfo = LeanRouteModels.find(models, strong)
    const input: ChoiceInput = {
      task: {
        kind: task.kind,
        risk: task.risk,
        files: task.files,
        hasCheck: lean.services.checks.configured(),
        contextTokens: context,
        hasImages: task.hasImages,
      },
      candidates,
      strong,
      ...(allowed ? { allowed } : {}),
      deny: router.deny,
      minChance: router.min_chance,
      shortlist: router.shortlist,
      budget: { perTask: settings.budget.per_task, leftInProject },
      ...(running && strongInfo
        ? { running: { model: running, switchUsd: LeanRouteModels.rewrite(strongInfo, talk.tokens) } }
        : {}),
    }
    // What one try of the strong model costs in real money, the conversation written into its cache included.
    const strongCandidate = candidates.find((item) => item.name === strong)
    const rewritten = running !== strong && strongCandidate?.allowanceUsed === undefined ? input.running?.switchUsd : 0
    const price = strongCandidate?.costUsd === undefined ? undefined : strongCandidate.costUsd + (rewritten ?? 0)
    const overProject = price !== undefined && price >= leftInProject
    const tooDear = overProject || (price !== undefined && price > settings.budget.per_task)
    const usedUp = (strongCandidate?.allowanceUsed ?? 0) >= 1
    if (tooDear || usedUp)
      seen.tooDear = {
        why: tooDear
          ? `one try of ${strong} costs more than the budget of the ${overProject ? "project" : "task"} leaves`
          : `the subscription allowance of ${strong} is used up`,
        limit: overProject ? "per_project" : "per_task",
        current: currentName,
      }
    const halt = Effect.fnUntraced(function* (why: string) {
      if (!log) return { why, limit: "per_task", current: currentName } satisfies Stop
      yield* note(turn, currentName, "budget", why)
      return undefined
    })
    const short = lean.services.choice.shortlist(input)
    if (short.stop) return yield* halt(short.stop)
    // Work with a high risk is offered only the strong model, so the allowed options come from the list without the risk.
    const firstOption = Effect.sync(
      () =>
        lean.services.choice
          .shortlist({ ...input, task: { ...input.task, risk: "normal" } })
          .options.find((option) => onList(turn.agent, option.name))?.name,
    )
    const risky = (name: string) => (task.risk === "high" && name === strong ? "risk" : "router")
    /** The answer about the risk can only raise it; the other answers are about the models. */
    const decide = (weights: ReadonlyMap<string, number>) =>
      lean.services.choice.pick(
        likely(weights.get(RISKY)) ? { ...input, task: { ...input.task, risk: "high" } } : input,
        new Map([...weights].filter(([value]) => value !== RISKY && !value.startsWith(KIND))),
      )
    if (short.decided) {
      const { model, why } = short.decided
      yield* settle({ model, why, pickedBy: risky(model), rule: "choice", instead: firstOption })
      return undefined
    }
    const decided = yield* lean.services.decisions.ask({
      point: turn.parentId ? "subagent" : "route",
      session: turn.session,
      agent: turn.agent,
      ...(turn.parentId ? { parentId: turn.parentId } : {}),
      question: "Which of these models will pass the checks of this task?",
      questionSet: "route-2",
      input: {
        task: LeanSecrets.redact(event.prompt.text),
        ...input.task,
        files: task.files.map((name) => LeanSecrets.redact(name)),
        candidates,
      },
      questions: [
        ...short.options.map((option) => ({
          value: option.name,
          text: `Will ${option.name} do this task so that it passes the checks?`,
          ...(option.costUsd === undefined ? {} : { costUsd: option.costUsd }),
        })),
        ...ABOUT_THE_TASK,
      ],
      excluded: short.excluded,
      rule: { name: "expected-cost", choose: (weights) => decide(weights).model },
    })
    if (!decided) {
      // An unknown price counts as inside the budget only when the choice rule let the model through.
      const offered = short.options.some((option) => option.name === strong)
      const fits = price === undefined ? offered : !tooDear
      const mayUse = !allowed || LeanRouteModels.listed(allowed, strong)
      const usable = fits && !usedUp && mayUse && !LeanRouteModels.denied(router.deny, strong)
      const next = usable ? strong : short.options.find((option) => option.name !== strong)?.name
      yield* note(turn, next ?? currentName, "no-answer", "no decision model answered", "failed")
      if (next) yield* apply(next, "no decision model answered", "router")
      return undefined
    }
    const raised = likely(decided.weights.get(RISKY))
    const picked = decide(decided.weights)
    const model = raised ? picked.model : decided.chosen
    task = { ...task, kind: kindOf(decided.weights) ?? task.kind, ...(raised ? { risk: "high" as const } : {}) }
    if (picked.stop) return yield* halt(picked.stop)
    yield* settle({
      model,
      why: picked.why,
      pickedBy: risky(model),
      decisionId: decided.id,
      instead: firstOption,
    })
    return undefined
  })

  /** Names the models that the choice cannot take for want of a price, or of a score where one is needed. */
  const without = Effect.fnUntraced(function* (candidates: ChoiceInput["candidates"], scored: boolean) {
    const connected = candidates.filter((item) => item.connected)
    const unpriced = connected.filter(
      (item) => (item.allowanceUsed === undefined ? item.costUsd : item.listUsd) === undefined,
    )
    const unscored = scored
      ? yield* lean.services.scores.missing(
          connected.filter((item) => item.score === undefined && !unpriced.includes(item)).map((item) => item.name),
        )
      : []
    // The efforts of one model are one name.
    const reasons = new Map<string, string>()
    for (const name of unscored) reasons.set(name.split("#")[0]!, "no score")
    for (const item of unpriced) reasons.set(item.name.split("#")[0]!, "no price")
    const all = [...reasons].map(([name, reason]) => `${name} (${reason})`).toSorted()
    if (!all.length) return undefined
    const rest = all.length - NAMED
    return [...all.slice(0, NAMED), ...(rest > 0 ? [`and ${rest} more`] : [])].join(", ")
  })

  /** The strong model, or the session's own if that one cannot be set; over the budget, the user is asked first. */
  const fallBack = Effect.fnUntraced(function* (turn: Turn, why: string, tooDear: Stop | undefined) {
    const strong = lean.settings().router.strong
    const own = turn.model ?? "the session's own model"
    if (!strong) return yield* note(turn, own, "fallback", `${why}; there is no strong model`, "failed")
    const unusable = `${why}; the strong model cannot be set`
    if (!onList(turn.agent, strong) || LeanRouteModels.denied(lean.settings().router.deny, strong))
      return yield* note(turn, own, "fallback", unusable, "failed")
    if (tooDear) return { ...tooDear, why: `${why}; ${tooDear.why}` }
    const done = yield* switchTo(turn, strong).pipe(
      Effect.timeoutOrElse({
        duration: SWITCH,
        orElse: () => Effect.die(new Error("setting the model took too long")),
      }),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("the router could not set the strong model", { cause }).pipe(Effect.as(undefined)),
      ),
    )
    if (done === undefined) return yield* note(turn, own, "fallback", unusable, "failed")
    if (!done) return yield* note(turn, own, "fallback", `${why}; a model was picked by hand meanwhile`, "failed")
    yield* note(turn, strong, "fallback", why, "failed")
    yield* remember(turn, { model: strong, pickedBy: "router", why, taskKind: "feature", risk: "normal" })
  })

  /** Asks the user whether a message goes on although the budget is reached. Without a yes it does not. */
  const ask = Effect.fnUntraced(function* (turn: Turn, stop: Stop) {
    yield* report(
      lean.services.log.write({
        kind: "stop",
        session: turn.session,
        agent: turn.agent,
        name: "router",
        status: "refused",
        reason: "limit",
        limit: stop.limit,
        used: stop.why,
      }),
      "the router could not log a stop",
    )
    const form = yield* session.form
      .create({
        sessionID: turn.session,
        title: "Budget reached",
        fields: [
          {
            key: "answer",
            type: "string",
            title: `The router stopped: ${stop.why}. Continue this message on ${stop.current}, or stop?`,
            required: true,
            options: [
              { value: "stop", label: "Stop" },
              { value: "continue", label: `Continue on ${stop.current}` },
            ],
          },
        ],
      })
      .pipe(Effect.orDie)
    const state = yield* Effect.gen(function* () {
      while (true) {
        const found = yield* session.form.get({ sessionID: turn.session, formID: form.id }).pipe(Effect.orDie)
        if (found.state.status !== "pending") return found.state
        yield* Effect.sleep("250 millis")
      }
    }).pipe(
      Effect.onInterrupt(() =>
        report(session.form.cancel({ sessionID: turn.session, formID: form.id }), "the question stays open"),
      ),
    )
    if (state.status === "answered" && state.answer.answer === "continue") return
    return yield* Effect.die(new Error(`The router stopped this message: ${stop.why}`))
  })

  /** The model a subagent was given by whoever started it, and the one it would have inherited. */
  const givenModel = Effect.fnUntraced(function* (parentID: Session.ID | undefined, model: string) {
    if (!parentID) return undefined
    const parent = yield* session.get({ sessionID: parentID }).pipe(Effect.orDie)
    // Persistent reasoning is the one effort a subagent does not inherit.
    const inherited = parent.model && LeanPick.name(parent.model).replace(/#persistent$/, "")
    return inherited === model ? undefined : { model, inherited }
  })

  /** Moves a session off a model it may not use. The router does not remember that model as the session's own. */
  const takeBack = Effect.fnUntraced(function* (turn: Turn, instead: string | undefined, why: string) {
    const standard = instead ? undefined : (yield* lean.ctx.model.default()).data
    const next = instead ?? (standard && `${standard.providerID}/${standard.id}`)
    yield* note(turn, next ?? "no model", "refused", why)
    if (!next) return turn
    yield* session.switchModel({ sessionID: turn.session, model: Model.Ref.parse(next) }).pipe(Effect.orDie)
    return { ...turn, model: next }
  })

  /** A program's `llm()` and the generate route of a session start a model without a message of their own. */
  const resolve = Effect.fn("LeanRouter.resolve")(function* (event: SessionModelResolve) {
    const { mode, deny } = lean.settings().router
    if (event.kind !== "generate" || mode === "off" || mode === "log") return
    const name = LeanPick.name(event.model)
    const info = yield* session.get({ sessionID: event.sessionID }).pipe(Effect.orDie)
    if (info.model?.providerID !== event.model.providerID || info.model.id !== event.model.id) {
      const why = yield* refused(event.sessionID, event.agent, name, 0)
      if (why) return yield* Effect.die(new Error(why))
      return
    }
    if (!LeanRouteModels.denied(deny, name)) return
    if ((yield* lean.picked(event.sessionID)) || (yield* agentModel(event.agent))) return
    return yield* Effect.die(new Error(`${name} is in lean.router.deny`))
  })

  /** A fork starts on the model the router set, so it has to know that and what to go back to. */
  const fork = Effect.fnUntraced(function* (id: Session.ID) {
    const origin = (yield* session.get({ sessionID: id }).pipe(Effect.orDie)).fork?.sessionID
    if (!origin) return
    const { set, base } = yield* read(origin)
    if (set) yield* write(id, { set, ...(base ? { base } : {}) })
  })

  const prompt = Effect.fn("LeanRouter.prompt")(function* (event: SessionPrompt) {
    const seen: Seen = {}
    const attempt = Effect.gen(function* () {
      const mode = lean.settings().router.mode
      if (mode === "off") return undefined
      const info = yield* session.get({ sessionID: event.sessionID }).pipe(Effect.orDie)
      // It stays on the model that the settings give the memory agent.
      if (LeanOrigin.readBy(info) !== undefined) return undefined
      const origin = LeanOrigin.of({ type: "user", metadata: event.metadata, parentID: info.parentID })
      // What the tool sends back to a model is not a new task.
      if (origin === "checks" || origin === "goal" || origin === "background") return undefined
      const agent = info.agent ?? Agent.ID.make("build")
      const settings = lean.settings()
      if (settings.memory.enabled && agent === settings.memory.agent) return undefined
      const asked: Turn = {
        session: event.sessionID,
        agent,
        ...(info.parentID ? { parentId: info.parentID } : {}),
        ...(info.model ? { model: LeanPick.name(info.model) } : {}),
      }
      seen.turn = asked
      const picked = yield* lean.picked(event.sessionID)
      if (picked) {
        yield* remember(asked, {
          model: picked,
          pickedBy: "user",
          why: "picked by hand",
          taskKind: "feature",
          risk: "normal",
        })
        return yield* overBudget(asked)
      }
      const memory = yield* read(asked.session)
      const own = yield* agentModel(agent)
      const named =
        asked.model && asked.model !== memory.set && asked.model !== own
          ? yield* givenModel(info.parentID, asked.model)
          : undefined
      // From here on a failure must not leave the session on a model that was not looked at.
      if (named && mode !== "log") seen.entitled = !own
      const context = named ? (yield* conversation(asked.session)).tokens + Math.ceil(event.prompt.text.length / 4) : 0
      const why = named && mode !== "log" ? yield* refused(asked.session, agent, named.model, context) : undefined
      if (named && !why && !own) {
        seen.entitled = false
        // The choice for the task before says nothing about this one.
        if (memory.route) yield* write(asked.session, { ...memory, route: undefined })
        return yield* overBudget(asked)
      }
      const turn = named && why ? yield* takeBack(asked, own ?? named.inherited, why) : asked
      seen.turn = turn
      if (own) {
        yield* remember(turn, {
          model: own,
          pickedBy: "agent_file",
          why: "set for this agent",
          taskKind: "feature",
          risk: "normal",
        })
        // Only what the router set itself is taken back.
        const back = memory.set && turn.model === memory.set && own !== memory.set && mode !== "log"
        if (back) yield* set(turn, own)
        return yield* overBudget(back ? { ...turn, model: own } : turn)
      }
      // Every step of a running turn reads the model again, so an escalated task would lose the strong one midway.
      const keep = memory.route?.pickedBy === "escalation" && isRunning(info.time) && onList(agent, memory.route.model)
      // The choice for the task before says nothing about this one, nor does its escalation.
      if (memory.route && !keep) yield* write(turn.session, { ...memory, route: undefined })
      seen.entitled = mode !== "log" && !keep
      return yield* choose(turn, event, keep, seen)
    })
    const failed = (why: string) =>
      Effect.suspend(() => {
        const turn = seen.turn
        if (!turn) return Effect.logWarning("the router could not look at a message", { why })
        if (!seen.entitled) return note(turn, turn.model ?? "the session's own model", "fallback", why, "failed")
        return fallBack(turn, why, seen.tooDear)
      }).pipe(
        Effect.timeoutOrElse({
          duration: FALL_BACK,
          orElse: () => Effect.logWarning("the router could not fall back in time"),
        }),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("the router could not fall back", { cause }),
        ),
      )
    const stop = yield* attempt.pipe(
      Effect.timeoutOrElse({ duration: DECIDE, orElse: () => failed("the router took too long") }),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("the router failed", { cause }).pipe(Effect.andThen(failed("the router failed"))),
      ),
    )
    if (!stop || !seen.turn) return
    // A model picked by hand is the user's word on the task, not on a used up project budget.
    if (stop.limit === "per_project" || !(yield* lean.picked(seen.turn.session))) yield* ask(seen.turn, stop)
  })

  /** With the router switched off only the budget of the project is looked at, for the limits. */
  const budgetOnly = Effect.fn("LeanRouter.budget")(function* (event: SessionPrompt) {
    if (lean.settings().router.mode !== "off") return
    const info = yield* session.get({ sessionID: event.sessionID }).pipe(Effect.orDie)
    if (LeanOrigin.readBy(info) !== undefined) return
    const origin = LeanOrigin.of({ type: "user", metadata: event.metadata, parentID: info.parentID })
    if (origin === "checks" || origin === "goal" || origin === "background") return
    const turn: Turn = {
      session: event.sessionID,
      agent: info.agent ?? Agent.ID.make("build"),
      ...(info.parentID ? { parentId: info.parentID } : {}),
      ...(info.model ? { model: LeanPick.name(info.model) } : {}),
    }
    const stop = yield* overBudget(turn)
    if (stop) yield* ask(turn, stop)
  })

  const current: Router["current"] = (id) => read(id).pipe(Effect.map((memory) => memory.route))

  const escalate: Router["escalate"] = Effect.fn("LeanRouter.escalate")(function* (id, tried) {
    const settings = lean.settings()
    const strong = settings.router.strong
    if (!strong || (settings.router.mode !== "auto" && settings.router.mode !== "fixed")) return false
    if (yield* lean.picked(id)) return false
    const info = yield* session.get({ sessionID: Session.ID.make(id) }).pipe(Effect.orDie)
    const agent = info.agent ?? Agent.ID.make("build")
    if (yield* agentModel(agent)) return false
    const memory = yield* read(id)
    const model = info.model ? LeanPick.name(info.model) : undefined
    if (memory.route?.pickedBy === "escalation" || model === strong) return false
    const last = yield* lean.services.checks.last(id)
    if (last && last.returns + 1 < settings.router.strong_after_failures) return false
    const turn: Turn = {
      session: info.id,
      agent,
      ...(info.parentID ? { parentId: info.parentID } : {}),
      ...(model ? { model } : {}),
    }
    const own = model ?? "the session's own model"
    if (!onList(agent, strong)) {
      yield* note(turn, own, "list", "no escalation: the strong model is not on the agent's list", "failed")
      return false
    }
    // Inside the budget: what the task and the project spent, and what one try of the strong model is expected to cost.
    const task = (yield* lean.services.log.current(id)).task
    const used = (yield* lean.services.log.attempts({ session: id }))
      .filter((attempt) => attempt.task === task)
      .reduce((sum, attempt) => sum + (attempt.costUsd ?? 0), 0)
    const found = LeanRouteModels.find(yield* available(), strong)
    const talk = yield* conversation(info.id)
    const taken = LeanRouteModels.candidate(yield* available(), strong, talk.tokens, yield* allowances(id))
    if ((taken.allowanceUsed ?? 0) >= 1) {
      yield* note(turn, own, "budget", "no escalation: the subscription allowance is used up", "failed")
      return false
    }
    const expected = found && taken.allowanceUsed === undefined ? (LeanRouteModels.cost(found, talk.tokens) ?? 0) : 0
    const overProject = (yield* spent) + expected >= settings.budget.per_project
    if (overProject || used + expected > settings.budget.per_task) {
      yield* note(turn, own, "budget", "no escalation: the budget is reached", "failed")
      return false
    }
    if (!(yield* switchTo(turn, strong))) return false
    yield* remember(turn, {
      model: strong,
      pickedBy: "escalation",
      why: "the checks failed",
      taskKind: memory.route?.taskKind ?? "fix",
      risk: memory.route?.risk ?? "normal",
    })
    yield* note(turn, strong, "escalation", "the checks failed")
    yield* report(
      session.synthetic({
        sessionID: info.id,
        text: `The stronger model takes over this task. What was tried: ${LeanSecrets.redact(tried)}`,
        metadata: LeanOrigin.CHECKS,
        resume: false,
      }),
      "the note for the strong model was not sent",
    )
    return true
  })

  /** Gives finished attempts with a result to the scores and tells the decision how it went. */
  const finished = Effect.fn("LeanRouter.finished")(function* (id: string) {
    // The log hears of the end at the same moment, and completes the attempt a little later.
    for (let waited = 0; waited < COMPLETE; waited += LOOK) {
      const newest = (yield* lean.services.log.attempts({ session: id })).at(-1)
      if (!newest || newest.endedAt !== undefined) break
      yield* Effect.sleep(LOOK)
    }
    const memory = yield* read(id)
    const known = new Set(((yield* storage.get(LEARNED + id)) ?? []) as readonly string[])
    const news = (yield* lean.services.log.attempts({ session: id })).filter(
      (attempt) => !known.has(attempt.id) && attempt.endedAt !== undefined && (attempt.verdict || attempt.failure),
    )
    if (!news.length) return
    const hasCheck = lean.services.checks.configured()
    for (const attempt of news) {
      yield* lean.services.scores.learn({ ...attempt, hasCheck })
      const route = memory.route
      if (route?.decisionId && route.model.startsWith(attempt.model))
        yield* lean.services.decisions.outcome(route.decisionId, {
          verdict: attempt.verdict === "PROVEN" ? "right" : attempt.failure === "model" ? "wrong" : "open",
        })
    }
    yield* storage.set(LEARNED + id, [...known, ...news.map((attempt) => attempt.id)])
  })

  const forget = (id: string) => storage.remove(KEY + id).pipe(Effect.andThen(storage.remove(LEARNED + id)))

  return { prompt, budgetOnly, resolve, fork, current, escalate, refusal, finished, forget, report }
}
