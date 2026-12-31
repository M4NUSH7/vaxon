export * as LeanLogRecord from "./record.js"

import { createHash, randomUUID } from "node:crypto"
import { Effect } from "effect"
import type { Lean } from "../lean.js"
import { LeanLines } from "../lines.js"
import { LeanOrigin } from "../origin.js"
import { LeanSecrets } from "../secrets.js"
import { LeanSettings } from "../settings.js"
import { LeanLogGit } from "./git.js"
import { LeanLogPrice } from "./price.js"
import { LeanLogStore, type Store } from "./store.js"

type Entry<K extends LeanLines.Kind> = LeanLines.Entry<K>

export const EVENTS = [
  "session.created",
  "session.renamed",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.cancelled",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.started",
  "session.step.first-token",
  "session.step.ended",
  "session.step.failed",
  "session.retry.scheduled",
  "session.text.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "permission.asked",
  "permission.replied",
] as const

const hash = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(value) ?? "")
    .digest("hex")
    .slice(0, 16)

/** Keeps the start and the end of a long text; the secrets go first, so that a cut cannot leave half of one. */
export function excerpt(text: string, mode: "none" | "excerpt" | "full") {
  if (mode === "none") return undefined
  const safe = LeanSecrets.redact(text)
  if (mode === "full" || safe.length <= 2000) return safe
  return `${safe.slice(0, 500)}\n[...]\n${safe.slice(-1500)}`
}

/** Lines that still run although the process that wrote them is gone, ended at the last sign of life in the log. */
export function abandoned(lines: readonly LeanLines.Line[]): readonly LeanLines.Line[] {
  const before = lines.filter((line) => line.at < performance.timeOrigin)
  const last = before.reduce((latest, line) => Math.max(latest, line.at + (line.took ?? 0)), 0)
  return before
    .filter((line) => line.status === "running")
    .map((line) => ({
      ...line,
      status: line.kind === "approval" ? "refused" : line.kind === "system" ? "ok" : "failed",
      took: last - line.at,
    }))
}

const modelName = (model: { readonly providerID: string; readonly id: string }) => `${model.providerID}/${model.id}`

/** Line the engine puts before the prompt of a new subagent. */
const SPAWNED = "You are a subagent spawned by another session.\n"

interface Tokens {
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cache: { readonly read: number; readonly write: number }
}

const counted = (tokens: Tokens): LeanLines.Tokens => ({
  input: tokens.input,
  cacheRead: tokens.cache.read,
  cacheWrite: tokens.cache.write,
  output: tokens.output,
  reasoning: tokens.reasoning,
})

/** What is known of a session while this process follows it. */
interface State {
  agent: string
  readonly parent?: string
  /** Id of the line of the agent call that started it, in its parent. */
  readonly cause?: string
  /** Files changed since the turn began. */
  readonly files: Set<string>
  /** Id of the line with these files, the same until the turn ends. */
  changes?: string
  hashes?: { readonly requestHash: string; readonly systemHash: string; readonly toolsHash: string }
  prompt?: string
  result?: string
  compactions: number
}

interface Pending {
  readonly type: string
  readonly text: string
  readonly origin: LeanOrigin.Origin
}

export function make(lean: Lean, store: Store, publish: (line: LeanLines.Line) => Effect.Effect<void>) {
  const states = new Map<string, State>()
  const inbox = new Map<string, Pending>()
  /** Actions that have a start line and no end line yet, by line id. */
  const running = new Map<string, Entry<"model"> | Entry<"tool"> | Entry<"approval">>()
  const tools = new Map<string, string>()
  /** Which tool call an open question is about, by the id of the question. */
  const calls = new Map<string, string>()
  const refused = new Set<string>()
  const agents = new Map<string, Entry<"agent">>()

  const emit = Effect.fnUntraced(function* (entry: LeanLines.Entry) {
    const written = store.write(entry)
    if (written.line) yield* publish(written.line)
    return written.id
  })

  const found = <A>(effect: Effect.Effect<A, unknown>) =>
    effect.pipe(Effect.catchCause(() => Effect.succeed(undefined)))

  const version = () => lean.ctx.app.version

  const system = (
    session: string,
    state: State,
    event: LeanLines.Of<"system">["event"],
    rest: Partial<Entry<"system">> = {},
  ) =>
    emit({
      kind: "system",
      event,
      session,
      agent: state.agent,
      name: event,
      status: "ok",
      ...(state.cause ? { parentId: state.cause } : {}),
      ...rest,
    })

  /** Follows a session from the first time it is seen, and writes its start line once. */
  const follow: (session: string) => Effect.Effect<State> = Effect.fnUntraced(function* (session: string) {
    const known = states.get(session)
    if (known) return known
    const info = yield* found(lean.ctx.session.get({ sessionID: session as never }))
    const parent = info?.parentID
    if (parent) yield* follow(parent)
    const listed = yield* found(lean.ctx.agent.list())
    const skills = yield* found(lean.ctx.skill.list())
    const changed = yield* found(lean.ctx.vcs.status())
    const again = states.get(session)
    if (again) return again
    const state: State = {
      agent: info?.agent ?? "main",
      files: new Set(),
      compactions: 0,
      ...(parent ? { parent, cause: `agent:${session}` } : {}),
    }
    states.set(session, state)
    for (const line of abandoned(store.lines(session))) yield* emit(line)
    const settings = lean.settings()
    const git = LeanLogGit.head(lean.folders.project)
    if (!store.lines(session).some((line) => line.id === `start:${session}`))
      yield* system(session, state, "start", {
        id: `start:${session}`,
        name: info?.title ?? "session",
        ...(parent ? { detail: parent } : {}),
        harness: version(),
        configHash: hash(settings),
        settings: lean.shown(),
        ...(git ? { git: { ...git, dirty: (changed?.data.length ?? 0) > 0 } } : {}),
        agents: (listed?.data ?? []).map((item) => ({ name: item.id, hash: hash(item) })),
        skills: (skills?.data ?? []).map((item) => ({ name: item.id, hash: hash(item) })),
        features: Object.entries(LeanSettings.enabled(settings))
          .filter(([, on]) => on)
          .map(([name]) => name),
      })
    if (parent) {
      const line: Entry<"agent"> = {
        id: `agent:${session}`,
        kind: "agent",
        session: parent,
        agent: states.get(parent)!.agent,
        name: state.agent,
        child: session,
        prompt: "",
        status: "running",
        at: Date.now(),
      }
      agents.set(session, line)
      yield* emit(line)
    }
    return state
  })

  const price = LeanLogPrice.price(lean)

  /** Money of one call: a subscription costs nothing extra, its normal price is kept. */
  const money = Effect.fnUntraced(function* (
    model: { providerID: string; id: string },
    cost: number,
    tokens: Tokens,
  ) {
    const allowances = yield* lean.host.allowances()
    const subscription = allowances.some((item) => item.providerID === model.providerID)
    return {
      costUsd: subscription ? 0 : cost,
      listUsd: (yield* price(model, tokens)) ?? cost,
      account: subscription ? ("subscription" as const) : ("key" as const),
    }
  })

  const refs = new Map<string, { providerID: string; id: string }>()

  const finish = Effect.fnUntraced(function* (id: string, rest: Record<string, unknown>) {
    const entry = running.get(id)
    if (!entry) return
    running.delete(id)
    yield* emit({ ...entry, ...rest } as LeanLines.Entry)
  })

  const start = Effect.fnUntraced(function* (entry: Entry<"model"> | Entry<"tool"> | Entry<"approval">) {
    running.set(entry.id!, entry)
    yield* emit(entry)
  })

  const base = (session: string, state: State) => ({
    session,
    agent: state.agent,
    ...(state.cause ? { parentId: state.cause } : {}),
  })

  /** The changed files of a turn are one line: written while it runs, completed when it ends. */
  const changed = (session: string, state: State, status: "running" | "ok") =>
    system(session, state, "files_changed", {
      id: (state.changes ??= `files:${randomUUID()}`),
      status,
      files: [...state.files].toSorted(),
      // The time of the last change, which orders the files of several sessions.
      at: Date.now(),
    })

  /** The end of a turn: what still runs did not finish, then the changed files and the reason. */
  const turn = Effect.fnUntraced(function* (
    session: string,
    state: State,
    reason: "done" | "error" | "interrupted",
    detail?: string,
  ) {
    for (const [id, entry] of [...running]) {
      // Also a title that did not arrive; one that comes later still renames the session.
      if (entry.session !== session) continue
      yield* finish(id, { status: entry.kind === "approval" ? "refused" : "failed" })
    }
    if (state.files.size > 0) yield* changed(session, state, "ok")
    state.files.clear()
    state.changes = undefined
    yield* emit({
      ...base(session, state),
      id: `stop:${randomUUID()}`,
      kind: "stop",
      name: "turn",
      reason,
      status: reason === "error" ? "failed" : "ok",
      ...(detail ? { detail } : {}),
    })
    const line = agents.get(session)
    if (!line) return
    yield* emit({
      ...line,
      prompt: state.prompt ?? "",
      ...(state.result === undefined ? {} : { result: excerpt(state.result, lean.settings().log.output) }),
      status: reason === "done" ? "ok" : "failed",
      took: Date.now() - line.at!,
    })
  })

  const handle = Effect.fnUntraced(function* (event: {
    readonly type: string
    readonly data: any
    readonly metadata?: Readonly<Record<string, unknown>>
  }) {
    const data = event.data
    const session: string = data.sessionID
    if (event.type === "session.created") {
      yield* follow(session)
      return
    }
    const state = yield* follow(session)
    switch (event.type) {
      case "session.renamed": {
        const start = store.lines(session).find((line) => line.id === `start:${session}`)
        if (start && start.kind === "system") yield* emit({ ...start, name: data.title })
        const id = `title:${session}`
        if (running.has(id)) yield* finish(id, { status: "ok" })
        else {
          // The end of a turn closed the title line as failed before the title arrived.
          const title = store.lines(session).find((line) => line.id === id)
          if (title?.status === "failed") yield* emit({ ...title, status: "ok" })
        }
        return
      }
      case "session.inbox.enqueued": {
        const item = data.item
        if (item.type !== "user" && item.type !== "synthetic") return
        const typed = item.type === "user" ? yield* lean.typed(session, data.inboxID) : undefined
        inbox.set(data.inboxID, {
          type: item.type,
          text: typed ?? item.payload.text,
          origin: LeanOrigin.of({
            type: item.type,
            metadata: item.payload.metadata,
            ...(state.parent ? { parentID: state.parent } : {}),
            ...(typed === undefined ? {} : { typed }),
          }),
        })
        return
      }
      case "session.inbox.cancelled": {
        inbox.delete(data.inboxID)
        return
      }
      case "session.inbox.delivered": {
        const item = inbox.get(data.inboxID)
        if (!item) return
        inbox.delete(data.inboxID)
        if (state.parent) {
          const prompt = item.text.startsWith(SPAWNED) ? item.text.slice(SPAWNED.length) : item.text
          state.prompt ??= LeanSecrets.redact(prompt)
          const line = agents.get(session)
          if (line) yield* emit({ ...line, prompt: state.prompt })
          return
        }
        if (item.type !== "user" || (item.origin !== "person" && item.origin !== "unknown")) return
        store.message(session)
        if (item.origin === "person")
          yield* emit({
            ...base(session, state),
            id: data.inboxID,
            kind: "user",
            name: "message",
            text: item.text,
            status: "ok",
          })
        return
      }
      case "session.execution.succeeded":
        yield* turn(session, state, "done")
        return
      case "session.execution.failed":
        yield* turn(session, state, "error", data.error.message)
        return
      case "session.execution.interrupted":
        yield* turn(session, state, "interrupted", data.reason)
        return
      case "session.step.started": {
        state.agent = data.agent
        refs.set(data.assistantMessageID, data.model)
        yield* start({
          ...base(session, state),
          id: data.assistantMessageID,
          kind: "model",
          purpose: "work",
          name: modelName(data.model),
          model: modelName(data.model),
          ...(data.model.variant ? { effort: data.model.variant } : {}),
          ...state.hashes,
          at: data.started,
          status: "running",
        })
        return
      }
      case "session.step.first-token": {
        const entry = running.get(data.assistantMessageID)
        if (entry?.kind === "model")
          running.set(data.assistantMessageID, { ...entry, firstTokenMs: Math.max(0, Date.now() - entry.at!) })
        return
      }
      case "session.retry.scheduled": {
        const entry = running.get(data.assistantMessageID)
        if (entry?.kind === "model") running.set(data.assistantMessageID, { ...entry, retries: data.attempt })
        return
      }
      case "session.step.ended":
      case "session.step.failed": {
        const known = state.files.size
        for (const file of data.files ?? []) state.files.add(file)
        if (state.files.size > known) yield* changed(session, state, "running")
        const model = refs.get(data.assistantMessageID)
        refs.delete(data.assistantMessageID)
        const spent =
          model && data.tokens ? yield* money(model, data.cost ?? 0, data.tokens) : undefined
        yield* finish(data.assistantMessageID, {
          status: data.error ? "failed" : "ok",
          ...(data.tokens ? { tokens: counted(data.tokens) } : {}),
          ...spent,
          ...(data.finish ? { finish: data.finish } : {}),
          ...(data.error ? { error: data.error.message } : {}),
        })
        return
      }
      case "session.text.ended": {
        if (state.parent) state.result = data.text
        return
      }
      case "session.tool.input.started": {
        tools.set(`${data.assistantMessageID}:${data.id}`, data.name)
        return
      }
      case "session.tool.called": {
        const id = `${data.assistantMessageID}:${data.id}`
        const name = tools.get(id) ?? "tool"
        yield* start({
          ...base(session, state),
          id,
          kind: "tool",
          name,
          input: LeanSecrets.redact(JSON.stringify(LeanLogStore.clean(data.input))),
          outputRef: `${data.assistantMessageID}/${data.id}`,
          ...(name === "shell" && typeof data.input.timeout === "number" ? { limitMs: data.input.timeout } : {}),
          at: Date.now(),
          status: "running",
        })
        return
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const id = `${data.assistantMessageID}:${data.id}`
        const name = tools.get(id) ?? "tool"
        tools.delete(id)
        // A call whose input could not be read fails without ever being called.
        if (!running.has(id))
          yield* start({
            ...base(session, state),
            id,
            kind: "tool",
            name,
            input: "",
            at: Date.now(),
            status: "running",
          })
        const text = (data.content ?? [])
          .flatMap((part: { type: string; text?: string }) => (part.type === "text" ? [part.text] : []))
          .join("\n")
        const output = excerpt(text || (data.error?.message ?? ""), lean.settings().log.output)
        const exit = data.metadata?.exit
        const status = data.metadata?.timeout
          ? "timeout"
          : data.error?.type === "permission.rejected" || refused.delete(data.id)
            ? "refused"
            : data.error || (typeof exit === "number" && exit !== 0)
              ? "failed"
              : "ok"
        yield* finish(id, {
          status,
          ...(output === undefined ? {} : { output }),
          ...(typeof exit === "number" ? { exit } : {}),
          ...(data.error ? { detail: data.error.message } : {}),
        })
        return
      }
      case "session.compaction.started": {
        state.compactions++
        return
      }
      case "session.compaction.ended":
      case "session.compaction.failed": {
        const model = data.model ?? undefined
        const spent = model && data.tokens ? yield* money(model, data.cost ?? 0, data.tokens) : undefined
        yield* emit({
          ...base(session, state),
          id: `summary:${session}:${randomUUID()}`,
          kind: "model",
          purpose: "summary",
          name: "summary",
          model: model ? modelName(model) : "unknown",
          status: data.error ? "failed" : "ok",
          ...(data.tokens ? { tokens: counted(data.tokens) } : {}),
          ...(spent ?? (data.cost === undefined ? {} : { costUsd: data.cost, listUsd: data.cost })),
          ...(data.error ? { error: data.error.message } : {}),
        })
        yield* system(session, state, "compaction", {
          status: data.error ? "failed" : "ok",
          detail: data.reason,
        })
        return
      }
      case "permission.asked": {
        const message = data.source?.type === "tool" ? `${data.source.messageID}:${data.source.id}` : undefined
        if (data.source?.type === "tool") calls.set(data.id, data.source.id)
        yield* start({
          ...base(session, state),
          id: data.id,
          kind: "approval",
          name: data.action,
          action: data.action,
          resource: data.resources.join(", "),
          ...(message ? { parentId: message } : {}),
          at: Date.now(),
          status: "running",
        })
        return
      }
      case "permission.replied": {
        const entry = running.get(data.requestID)
        const call = calls.get(data.requestID)
        calls.delete(data.requestID)
        if (data.reply === "reject" && call) refused.add(call)
        if (!entry) return
        yield* finish(data.requestID, {
          status: data.reply === "reject" ? "refused" : "ok",
          answer: data.reply,
          by: event.metadata?.["vaxon.answered"] === "automatic" ? "automatic" : "user",
          waitedMs: Math.max(0, Date.now() - entry.at!),
        })
        return
      }
    }
  })

  return {
    handle,
    follow,
    /** Fingerprints of what is about to be sent for a session's next call. */
    context: (event: {
      readonly sessionID: string
      readonly system: readonly unknown[]
      readonly messages: readonly unknown[]
      readonly tools: Readonly<Record<string, unknown>>
    }) => {
      const state = states.get(event.sessionID)
      if (!state) return
      const systemHash = hash(event.system)
      const toolsHash = hash(event.tools)
      state.hashes = { systemHash, toolsHash, requestHash: hash([systemHash, toolsHash, event.messages]) }
    },
    title: Effect.fnUntraced(function* (session: string, model: { providerID: string; id: string }) {
      const state = yield* follow(session)
      yield* start({
        ...base(session, state),
        id: `title:${session}`,
        kind: "model",
        purpose: "title",
        name: "title",
        model: modelName(model),
        at: Date.now(),
        status: "running",
      })
    }),
    /** New settings were put in force. */
    changed: Effect.fnUntraced(function* () {
      const settings = lean.settings()
      for (const [session, state] of states)
        yield* system(session, state, "config", { configHash: hash(settings), settings: lean.shown() })
    }),
    /** The log is switched off or the tool closes. */
    close: Effect.fnUntraced(function* () {
      for (const [session, state] of states) yield* system(session, state, "end", { id: `end:${session}` })
    }),
  }
}
