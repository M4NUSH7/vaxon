export * as LeanLimits from "./index.js"

import { Session } from "@vaxon/schema/session"
import { Tool } from "@vaxon/schema/tool"
import { Clock, DateTime, Effect, Scope, Stream } from "effect"
import type { Lean, Register } from "../lean.js"
import { LeanLogPrice } from "../log/price.js"
import { LeanOrigin } from "../origin.js"
import { LeanLimitRules } from "./rules.js"

const STORED = "limits:"
/** The session that created this one, and the sessions that one created: apart, as the folders of both write them. */
const CREATOR = "limits-creator:"
const CREATED = "limits-created:"
const TICK = "200 millis"
/** The most that one look adds, in milliseconds: a longer gap means that the PC slept. */
const LONGEST = 2000
/** Money is compared at every so many ticks, because it reads every session of the tree. */
const MONEY = 10
const NOTHING = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

interface Model {
  readonly providerID: string
  readonly id: string
}

/** What is kept of a session. */
interface Stored {
  readonly ms?: number
  readonly since?: number
  readonly reported?: boolean
  readonly covered?: number
  readonly sorted?: number
  readonly noted?: boolean
  readonly model?: Model
  readonly cost?: number
}

/** How far the calls of a session are sorted into paid and covered. */
interface Sorting {
  /** Normal price of the calls that a subscription paid; the engine counts it as money. */
  covered: number
  /** Start of the newest call that was sorted into paid and covered, in milliseconds since 1970. */
  sorted: number
  /** What the engine had counted when its calls were last sorted; unknown for what an earlier version stored. */
  cost?: number
  /** What the engine had counted before the limits looked: only that may be covered without a call; gone once sorted. */
  before?: number
}

/** One session and what it has used. */
interface Node extends Sorting {
  readonly id: string
  readonly parent?: string
  /** The session that a session of the memory agent reads: what it uses counts there. */
  readonly reads?: string
  /** The session whose model created this one: what it uses counts there. */
  creator?: string
  agent: string
  /** Working time of this session, its subagents and the memory agent together, in milliseconds. */
  ms: number
  busy: boolean
  /** Questions to the user that are open; time does not count while there is one. */
  readonly waiting: Set<string>
  /** When a limit was first reached, in milliseconds since 1970. */
  since?: number
  /** The report was asked for and sent to the model: no further request follows. */
  reported: boolean
  /** The report is in the history and waits for its request. */
  asked: boolean
  /** Working time at which running work is interrupted. */
  until?: number
  /** The person was told that the money limit cannot be checked. */
  noted: boolean
  /** The model of the last request. */
  model?: Model
}

export const register: Register = Effect.fn("LeanLimits.register")(function* (lean: Lean) {
  const scope = yield* Scope.Scope
  const ctx = lean.ctx
  const nodes = new Map<string, Node>()
  /** The sessions of the memory agent by the session they read; those of before are looked up once. */
  const readers = { by: new Map<string, Set<string>>(), listed: false }
  const price = LeanLogPrice.price(lean)
  const clock = { last: yield* Clock.currentTimeMillis }

  // Metadata can be changed from outside, so a session above may lead back to one below.
  const chain = (node: Node, below: readonly Node[] = []): Node[] => {
    const id = node.parent ?? node.reads ?? node.creator
    const above = id === undefined ? undefined : nodes.get(id)
    const found = [...below, node]
    return above && !found.includes(above) ? chain(above, found) : found
  }
  const root = (node: Node) => chain(node).at(-1)!
  // A subagent runs in the background, so its open question holds up nobody but itself.
  const working = () => [...nodes.values()].filter((node) => node.busy && !node.waiting.size)

  /** Adds the time since the last call to every session that was working, and to those above it. */
  const advance = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    // Nothing when the clock was set back.
    const delta = Math.min(Math.max(now - clock.last, 0), LONGEST)
    clock.last = now
    for (const node of new Set(working().flatMap((item) => chain(item)))) node.ms += delta
  })

  const info = (id: string) =>
    ctx.session.get({ sessionID: id as never }).pipe(Effect.catchCause(() => Effect.succeed(undefined)))

  const belongs = (id: string, reads: string) =>
    void readers.by.set(reads, (readers.by.get(reads) ?? new Set<string>()).add(id))

  const creatorOf = (id: string) =>
    ctx.storage.get(CREATOR + id).pipe(
      Effect.orDie,
      Effect.map((by) => (typeof by === "string" ? by : undefined)),
    )

  const load: (id: string, below?: readonly string[]) => Effect.Effect<Node | undefined> = Effect.fnUntraced(function* (
    id: string,
    below: readonly string[] = [],
  ) {
    const known = nodes.get(id)
    if (known) {
      // A new session may start to work before the call that created it has ended.
      if (known.parent ?? known.reads ?? known.creator) return known
      known.creator = yield* creatorOf(id)
      if (known.creator !== undefined && !below.includes(known.creator)) yield* load(known.creator, [...below, id])
      return known
    }
    const session = yield* info(id)
    if (!session) return undefined
    const stored = (yield* ctx.storage.get(STORED + id).pipe(Effect.orDie)) as Stored | undefined
    const reads = LeanOrigin.readBy(session)
    if (reads !== undefined) belongs(id, reads)
    const creator = yield* creatorOf(id)
    const above = session.parentID ?? reads ?? creator
    if (above !== undefined && above !== id && !below.includes(above)) yield* load(above, [...below, id])
    const node = nodes.get(id) ?? {
      id,
      parent: session.parentID,
      reads,
      creator,
      agent: session.agent ?? "build",
      ms: stored?.ms ?? 0,
      busy: false,
      waiting: new Set<string>(),
      since: stored?.since,
      reported: stored?.reported ?? false,
      asked: false,
      covered: stored?.covered ?? 0,
      // A fork starts with copies of older calls, which its own cost does not hold.
      sorted: stored?.sorted ?? DateTime.toEpochMillis(session.time.created),
      cost: stored ? stored.cost : 0,
      before: session.cost,
      noted: stored?.noted ?? false,
      model: stored?.model,
    }
    nodes.set(id, node)
    return node
  })

  const save = (node: Node) =>
    ctx.storage
      .set(STORED + node.id, {
        ms: node.ms,
        reported: node.reported,
        covered: node.covered,
        sorted: node.sorted,
        ...(node.cost === undefined ? {} : { cost: node.cost }),
        noted: node.noted,
        ...(node.model === undefined ? {} : { model: { providerID: node.model.providerID, id: node.model.id } }),
        ...(node.since === undefined ? {} : { since: node.since }),
      })
      .pipe(Effect.orDie)

  /** Saves a session and those above it: their time went on with it, also while they did nothing themselves. */
  const saveAll = (node: Node) => Effect.forEach(chain(node), save, { discard: true })

  const list = Effect.fnUntraced(function* (filter: Readonly<Record<string, string | null>>) {
    const found = []
    let cursor: string | undefined
    do {
      const page = yield* ctx.session.list((cursor === undefined ? filter : { cursor }) as never).pipe(Effect.orDie)
      found.push(...page.data)
      cursor = page.data.length ? page.cursor.next : undefined
    } while (cursor !== undefined)
    return found
  })

  /** What is real of the engine's cost: a call on a subscription costs nothing extra, as in the log. */
  const real = (cost: number, covered: number) => Math.max(0, Number((cost - covered).toFixed(9)))

  /** Asks for the allowances once, however many sessions are sorted with it; nothing when they cannot be read. */
  const asking = Effect.cached(
    Effect.suspend(() => lean.host.allowances()).pipe(Effect.catchCause(() => Effect.succeed(undefined))),
  )

  /** Sorts what the engine counted since the last time; false when that cannot be done now. */
  const sort = Effect.fnUntraced(function* (session: Session.Info, entry: Sorting, ask: Effect.Success<typeof asking>) {
    const messages = yield* ctx.session
      .context({ sessionID: session.id })
      .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    if (!messages) return false
    const calls = messages.flatMap((message) =>
      (message.type === "assistant" || (message.type === "compaction" && message.status === "completed")) &&
      message.cost !== undefined
        ? [
            {
              at: DateTime.toEpochMillis(message.time.created),
              cost: message.cost,
              provider: message.model?.providerID,
            },
          ]
        : [],
    )
    // Asked only for new cost: it may go over the network.
    const needed = calls.some((call) => call.at > entry.sorted) || real(session.cost, entry.cost ?? session.cost) > 0
    const allowances = needed ? yield* ask : []
    if (!allowances) return false
    // Nothing is waited for from here on: two checks at once must not count a call twice.
    const fresh = calls.filter((call) => call.at > entry.sorted)
    const known = (entry.cost ?? 0) + fresh.reduce((sum, call) => sum + call.cost, 0)
    const covers = (id: string | undefined) => allowances.some((item) => item.providerID === id)
    for (const call of fresh) {
      entry.sorted = Math.max(entry.sorted, call.at)
      if (covers(call.provider)) entry.covered += call.cost
    }
    // Cost that no call explains, such as that of calls from before a compaction, is covered only when every call is.
    const created = DateTime.toEpochMillis(session.time.created)
    const own = calls.filter((call) => call.at > created && call.provider !== undefined).map((call) => call.provider)
    const every = own.length ? own.every(covers) : covers(session.model?.providerID)
    // What an earlier version stored does not say which cost its sum holds.
    if (entry.cost !== undefined && every) entry.covered += real(Math.min(entry.before ?? 0, session.cost), known)
    entry.cost = session.cost
    entry.before = undefined
    return true
  })

  /** Real money of one session, without its subagents. */
  const paid = Effect.fnUntraced(function* (id: string, ask?: Effect.Success<typeof asking>) {
    const session = yield* info(id)
    if (!session) return 0
    const node = yield* load(id)
    if (!node || session.cost === 0) return session.cost
    if (session.cost !== node.cost && (yield* sort(session, node, ask ?? (yield* asking)))) yield* save(node)
    return real(session.cost, node.covered)
  })

  /** The same for a session that nobody follows. It is only looked at, so that it gets no time and no note. */
  const past = Effect.fnUntraced(function* (session: Session.Info, ask: Effect.Success<typeof asking>) {
    if (session.cost === 0) return 0
    const stored = (yield* ctx.storage.get(STORED + session.id).pipe(Effect.orDie)) as Stored | undefined
    if (stored?.cost === session.cost) return real(session.cost, stored.covered ?? 0)
    const entry: Sorting = {
      covered: stored?.covered ?? 0,
      sorted: stored?.sorted ?? DateTime.toEpochMillis(session.time.created),
      cost: stored ? stored.cost : 0,
      before: session.cost,
    }
    if (!(yield* sort(session, entry, ask))) return real(session.cost, entry.covered)
    // It may have started to work while it was read: then it is sorted as a followed one.
    if (nodes.has(session.id)) return yield* paid(session.id, ask)
    yield* ctx.storage.set(STORED + session.id, JSON.parse(JSON.stringify({ ...stored, ...entry }))).pipe(Effect.orDie)
    return real(session.cost, entry.covered)
  })

  /** The sessions of the memory agent that read this one. */
  const readersOf = Effect.fnUntraced(function* (id: string) {
    if (!readers.listed) {
      for (const session of yield* list({ project: ctx.location.project.id, parentID: null })) {
        const reads = LeanOrigin.readBy(session)
        if (reads !== undefined) belongs(session.id, reads)
      }
      readers.listed = true
    }
    return [...(readers.by.get(id) ?? [])]
  })

  /** The sessions that the model of this one created. */
  const createdBy = Effect.fnUntraced(function* (id: string) {
    const prefix = `${CREATED}${id}:`
    const found: string[] = []
    let after: string | undefined
    do {
      const page = yield* ctx.storage.scan({ prefix, ...(after === undefined ? {} : { after }) }).pipe(Effect.orDie)
      found.push(...page.entries.map((entry) => entry.key.slice(prefix.length)))
      after = page.next
    } while (after !== undefined)
    return found
  })

  /** Counts a session below the one that created it. */
  const created = Effect.fnUntraced(function* (id: string, by: string) {
    yield* ctx.storage.set(CREATOR + id, by).pipe(Effect.orDie)
    yield* ctx.storage.set(`${CREATED}${by}:${id}`, true).pipe(Effect.orDie)
  })

  /** Real money of a session, its subagents, the sessions they created and the memory agent that read them. */
  const spent: (id: string, above?: readonly string[]) => Effect.Effect<number> = Effect.fnUntraced(function* (
    id: string,
    above: readonly string[] = [],
  ) {
    const own = yield* paid(id)
    const seen = [...above, id]
    const children = (yield* list({ parentID: id })).map((child) => child.id as string)
    const next = [...children, ...(yield* readersOf(id)), ...(yield* createdBy(id))].filter(
      (item) => !seen.includes(item),
    )
    const below = yield* Effect.forEach(next, (item) => spent(item, seen))
    return below.reduce((sum, value) => sum + value, own)
  })

  const minutes = (node: Node) => node.ms / 60_000

  /** The limits that count for a session: its own, those of the subagents above it, then that of the whole session. */
  const levels = Effect.fnUntraced(function* (node: Node, money: boolean) {
    const settings = lean.settings().limits
    const found: LeanLimitRules.Level[] = []
    for (const item of chain(node)) {
      const file = lean.agentFile(item.agent)?.limits
      // Without a general setting for it, the session the user talks to has only what its agent file names.
      const limit =
        item.parent !== undefined
          ? LeanLimitRules.subagent(settings.agent, file)
          : { minutes: file?.minutes, dollars: file?.dollars }
      if (limit.minutes === undefined && limit.dollars === undefined) continue
      const dollars = money ? yield* spent(item.id) : 0
      found.push({ scope: "agent", ...limit, used: { minutes: minutes(item), dollars } })
    }
    const top = root(node)
    const dollars = money ? yield* spent(top.id) : 0
    found.push({ scope: "session", ...settings.session, used: { minutes: minutes(top), dollars } })
    return found
  })

  const exceeded = (node: Node, money: boolean) => levels(node, money).pipe(Effect.map(LeanLimitRules.reached))

  const line = (node: Node, hit: LeanLimitRules.Hit) =>
    lean.services.log
      .write({
        kind: "stop",
        // One line for each time a limit is reached; a later write completes it.
        id: `limit_${node.id}_${node.since}`,
        session: node.id,
        agent: node.agent,
        ...(node.parent === undefined ? {} : { parentId: node.parent }),
        name: "limit",
        status: "ok",
        reason: "limit",
        limit: hit.limit,
        used: hit.used,
      })
      .pipe(Effect.catchCause((cause) => Effect.logWarning("the stop could not be logged", { cause })))

  /** Ends the running work with the engine's own interrupt, then writes the stop line. */
  const stop = Effect.fnUntraced(function* (node: Node, hit: LeanLimitRules.Hit) {
    node.until = undefined
    node.since ??= yield* Clock.currentTimeMillis
    const written = line(node, hit)
    // Forked: this may be called from inside the run that the interrupt ends.
    yield* ctx.session.interrupt({ sessionID: node.id as never }).pipe(
      Effect.andThen(written),
      Effect.catchCause((cause) => Effect.logWarning("a session at its limit could not be interrupted", { cause })),
      Effect.forkIn(scope),
    )
  })

  /** The model of the next request, chosen in the engine's order; nothing when it cannot be used. */
  const next = Effect.fnUntraced(function* (node: Node) {
    const listed = (yield* ctx.model.list().pipe(Effect.catchCause(() => Effect.succeed(undefined))))?.data ?? []
    const find = (model: Model | undefined) =>
      model && listed.find((item) => item.providerID === model.providerID && item.id === model.id)
    const session = yield* info(node.id)
    if (session?.model) return find(session.model)
    const agents = (yield* ctx.agent.list().pipe(Effect.catchCause(() => Effect.succeed(undefined))))?.data ?? []
    const own = find(agents.find((item) => item.id === (session?.agent ?? node.agent))?.model) ?? find(node.model)
    if (own) return own
    return (yield* ctx.model.default().pipe(Effect.catchCause(() => Effect.succeed(undefined))))?.data ?? undefined
  })

  /** Says once per session that its model has no price, so that its money cannot be counted. */
  const note = Effect.fnUntraced(function* (node: Node) {
    if (node.noted) return undefined
    const model = yield* next(node)
    if (!model || (yield* price(model, NOTHING)) !== undefined) return undefined
    node.noted = true
    yield* save(node)
    const text = `The money limit cannot be checked: ${model.providerID}/${model.id} has no known price`
    yield* lean.services.log
      .write({
        kind: "system",
        event: "config",
        session: node.id,
        agent: node.agent,
        name: "limit",
        status: "ok",
        detail: text,
      })
      .pipe(Effect.catchCause((cause) => Effect.logWarning("the note could not be logged", { cause })))
    return text
  })

  const clear = (node: Node) => {
    node.since = undefined
    node.until = undefined
    node.reported = false
    node.asked = false
  }

  yield* ctx.session
    .hook("experimental.step", (event) =>
      Effect.gen(function* () {
        const node = yield* load(event.sessionID)
        if (!node) return
        yield* advance
        node.busy = true
        const unknown = yield* note(node)
        if (unknown)
          event.messages.push({
            text: `${unknown}. This is a note for the user: go on with the work.`,
            description: unknown,
            metadata: { source: "limits" },
          })
        const hit = yield* exceeded(node, true)
        if (!hit) {
          clear(node)
          return yield* saveAll(node)
        }
        node.since ??= yield* Clock.currentTimeMillis
        // Nobody waits for a report of the memory agent.
        if (node.reported || node.reads !== undefined) {
          yield* saveAll(node)
          yield* stop(node, hit)
          // The interrupt ends this wait, so no request is made.
          return yield* Effect.never
        }
        yield* saveAll(node)
        // A step runs again after a compaction inside it; the report is asked for once.
        if (node.asked) return
        node.asked = true
        node.until = node.ms + hit.grace
        event.messages.push({
          text: `Limit reached: ${hit.text}. Do not call any more tools. Reply now with a short final report: what is done, what is left, and what is not verified.`,
          description: `Limit reached: ${hit.text}`,
          metadata: { source: "limits" },
        })
      }),
    )
    .pipe(Effect.orDie)

  yield* ctx.session
    .hook("context", (event) =>
      Effect.gen(function* () {
        const node = nodes.get(event.sessionID)
        if (!node) return
        node.agent = event.agent
        node.model = event.model
        if (!node.asked) return
        node.asked = false
        node.reported = true
        yield* save(node)
      }),
    )
    .pipe(Effect.orDie)

  yield* ctx.tool
    .hook("execute.before", (event) =>
      nodes.get(event.sessionID)?.reported
        ? Effect.fail(new Tool.Error({ message: "A limit is reached. No more tools: give your final report." }))
        : Effect.void,
    )
    .pipe(Effect.orDie)

  // The engine keeps nothing about who created a session, so it is taken from the call.
  const creates = (event: { readonly info?: Tool.Info }) =>
    event.info?.options?.namespace === "vaxon.session" && event.info.name === "create"
  yield* ctx.tool
    .hook("execute.after", (event) => {
      if (!creates(event)) return Effect.void
      const output =
        event.status === "completed" ? (event.result.output as { sessionID?: unknown } | undefined) : undefined
      return typeof output?.sessionID === "string" ? created(output.sessionID, event.sessionID) : Effect.void
    })
    .pipe(Effect.orDie)

  const finished = Effect.fnUntraced(function* (node: Node) {
    node.busy = false
    node.asked = false
    node.until = undefined
    node.waiting.clear()
    if (node.reported) {
      const hit = yield* exceeded(node, true)
      if (hit) yield* line(node, hit)
    }
    // Sorted now, because a summary would take the calls out of reach.
    yield* paid(node.id)
    yield* saveAll(node)
  })

  yield* ctx.event
    .subscribe({
      types: [
        "session.execution.started",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.deleted",
        "permission.asked",
        "permission.replied",
        "form.created",
        "form.replied",
        "form.cancelled",
      ],
    })
    .pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          yield* advance
          if (event.type === "session.deleted") {
            const id = event.data.sessionID
            nodes.delete(id)
            const by = yield* creatorOf(id)
            const keys = [
              STORED + id,
              ...(by !== undefined ? [CREATOR + id, `${CREATED}${by}:${id}`] : []),
              ...(yield* createdBy(id)).flatMap((item) => [CREATOR + item, `${CREATED}${id}:${item}`]),
            ]
            return yield* Effect.forEach(keys, (key) => ctx.storage.remove(key).pipe(Effect.orDie), { discard: true })
          }
          if (event.type === "permission.asked") {
            ;(yield* load(event.data.sessionID))?.waiting.add(event.data.id)
            return
          }
          if (event.type === "permission.replied")
            return void nodes.get(event.data.sessionID)?.waiting.delete(event.data.requestID)
          if (event.type === "form.created") {
            ;(yield* load(event.data.form.sessionID))?.waiting.add(event.data.form.id)
            return
          }
          if (event.type === "form.replied" || event.type === "form.cancelled")
            return void nodes.get(event.data.sessionID)?.waiting.delete(event.data.id)
          const node = yield* load(event.data.sessionID)
          if (!node) return
          if (event.type === "session.execution.started") return void (node.busy = true)
          yield* finished(node)
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

  // Time also runs out while nothing happens, such as a command that hangs, and one step can spend many times.
  const ticks = { count: 0 }
  const tick = Effect.gen(function* () {
    yield* advance
    const money = ticks.count++ % MONEY === 0
    for (const node of working()) {
      // A working subagent is stopped by its own count first, so that its report can reach this session.
      if (working().some((other) => other.parent === node.id)) continue
      if (node.until === undefined) {
        const hit = yield* exceeded(node, money)
        if (!hit) continue
        node.since ??= yield* Clock.currentTimeMillis
        node.until = node.ms + (node.reads === undefined ? hit.grace : 0)
      }
      if (node.ms < node.until) continue
      const hit = yield* exceeded(node, true)
      if (hit) yield* stop(node, hit)
      else node.until = undefined
    }
  })
  const always = (look: typeof tick) =>
    Effect.sleep(TICK).pipe(
      Effect.andThen(look),
      Effect.catchCause((cause) => Effect.logWarning("the limits could not be checked", { cause })),
      Effect.forever,
      Effect.forkScoped,
    )
  yield* always(tick)
  // Apart, because a check may wait for the network and a gap that long would look like sleep.
  yield* always(advance)

  const usage = Effect.fnUntraced(function* (session: string, whole: boolean) {
    yield* advance
    const node = yield* load(session)
    if (!node) return { minutes: 0, dollars: 0 }
    const counted = whole ? root(node) : node
    return { minutes: minutes(counted), dollars: yield* spent(counted.id) }
  })
  yield* lean.provide("limits", {
    session: (session) => usage(session, true),
    agent: (session) => usage(session, false),
    project: () =>
      Effect.gen(function* () {
        const ask = yield* asking
        const costs = yield* Effect.forEach(
          yield* list({ project: ctx.location.project.id }),
          (session) => (nodes.has(session.id) ? paid(session.id, ask) : past(session, ask)),
          // The first look reads every session, inside the user's first message.
          { concurrency: 8 },
        )
        return costs.reduce((sum, cost) => sum + cost, 0)
      }),
  })
})
