import { readFileSync } from "node:fs"
import { Effect, PubSub, Stream } from "effect"
import { LeanFeatures } from "../../../src/features"
import type { Register } from "../../../src/lean"
import type { Entry, Line } from "../../../src/lines"
import { INERT, type Attempt, type Fact, type SessionSummary } from "../../../src/services"

/** What a test puts into the project before the start; the file is named by LEAN_TEST_SEED. */
export interface Seed {
  readonly sessions?: readonly SessionSummary[]
  readonly lines?: readonly Line[]
  readonly attempts?: readonly Attempt[]
  readonly facts?: readonly (Fact & { readonly endedAt?: number })[]
}

/** Stands in for the activity log and the memory: it keeps what real sessions of the tool do, until the tool ends. */
const log: Register = Effect.fnUntraced(function* (lean) {
  const seed: Seed = process.env.LEAN_TEST_SEED ? JSON.parse(readFileSync(process.env.LEAN_TEST_SEED, "utf8")) : {}
  const lines = new Map<string, Line>((seed.lines ?? []).map((line) => [line.id, line]))
  const titles = new Map<string, string>()
  const news = yield* PubSub.unbounded<Line>()
  const of = (session: string) => [...lines.values()].filter((line) => line.session === session)
  const write = (entry: Entry) =>
    Effect.suspend(() => {
      const id = entry.id ?? `line-${lines.size + 1}`
      const line = {
        v: 1,
        seq: lines.get(id)?.seq ?? lines.size + 1,
        task: 1,
        attempt: 1,
        at: lines.get(id)?.at ?? Date.now(),
        ...entry,
        id,
      } as Line
      lines.set(id, line)
      return PubSub.publish(news, line).pipe(Effect.as(id))
    })
  const summary = (id: string): SessionSummary => {
    const own = of(id)
    const calls = own.filter((line) => line.kind === "model")
    // A subagent and a run of the memory agent are known by their start lines, as in the real log.
    const start = own.find((line) => line.kind === "system" && line.event === "start")
    return {
      id,
      file: `${id}.jsonl`,
      title: titles.get(id) ?? start?.name ?? id,
      ...(start ? { agent: start.agent } : {}),
      ...(start?.detail ? { parent: start.detail } : {}),
      startedAt: own[0]!.at,
      configHash: "test",
      harness: "test",
      costUsd: calls.reduce((sum, line) => sum + (line.costUsd ?? 0), 0),
      listUsd: calls.reduce((sum, line) => sum + (line.listUsd ?? 0), 0),
      tokens: calls.reduce((sum, line) => sum + (line.tokens ? line.tokens.input + line.tokens.output : 0), 0),
      agents: new Set(own.map((line) => line.agent)).size,
      failures: own.filter((line) => line.status === "failed").length,
      timeouts: own.filter((line) => line.status === "timeout").length,
    }
  }
  yield* lean.provide("log", {
    ...INERT.log,
    write,
    lines: (session, after = 0) => Effect.sync(() => of(session).filter((line) => line.seq > after)),
    sessions: () =>
      Effect.sync(() => [
        ...[...new Set([...lines.values()].map((line) => line.session))]
          .filter((id) => !seed.sessions?.some((session) => session.id === id))
          .map(summary),
        ...(seed.sessions ?? []),
      ]),
    attempts: () => Effect.succeed(seed.attempts ?? []),
    live: Stream.fromPubSub(news),
  })
  if (seed.facts)
    yield* lean.provide("memory", {
      ...INERT.memory,
      state: () => Effect.succeed({ facts: seed.facts!.length, rejected: 0, intact: true }),
      list: (options) => Effect.succeed(seed.facts!.filter((fact) => options?.ended || fact.endedAt === undefined)),
    })

  yield* lean.ctx.session
    .hook("prompt", (event) =>
      Effect.gen(function* () {
        const info = yield* lean.ctx.session.get({ sessionID: event.sessionID })
        titles.set(event.sessionID, info.title ?? event.sessionID)
        yield* write({
          kind: "user",
          session: event.sessionID,
          agent: "main",
          name: "message",
          text: event.prompt.text,
          status: "ok",
        })
      }).pipe(Effect.orDie),
    )
    .pipe(Effect.orDie)
  yield* lean.ctx.event
    .subscribe({
      types: ["session.step.started", "session.step.ended", "session.tool.called", "session.tool.success"],
    })
    .pipe(
      Stream.runForEach((event) => {
        const session = event.data.sessionID
        const common = { session, agent: "main" }
        if (event.type === "session.step.started" || event.type === "session.step.ended") {
          const id = `model-${event.data.assistantMessageID}`
          const call = { ...common, id, kind: "model", name: "model call", purpose: "work" } as const
          if (event.type === "session.step.started")
            return write({ ...call, model: `${event.data.model.providerID}/${event.data.model.id}`, status: "running" })
          const before = lines.get(id)
          const { input, output, reasoning, cache } = event.data.tokens
          return write({
            ...call,
            model: before?.kind === "model" ? before.model : "",
            took: Date.now() - (before?.at ?? Date.now()),
            tokens: { input, output, reasoning, cacheRead: cache.read, cacheWrite: cache.write },
            costUsd: event.data.cost,
            status: "ok",
          })
        }
        const id = `tool-${event.data.id}`
        const tool = { ...common, id, kind: "tool", name: "tool call" } as const
        if (event.type === "session.tool.called")
          return write({ ...tool, input: JSON.stringify(event.data.input), status: "running" })
        const before = lines.get(id)
        return write({
          ...tool,
          input: before?.kind === "tool" ? before.input : "",
          output: event.data.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
          took: Date.now() - (before?.at ?? Date.now()),
          status: "ok",
        })
      }),
      Effect.orDie,
      Effect.forkScoped({ startImmediately: true }),
    )
})

const place = LeanFeatures.ALL.findIndex((feature) => feature.folder === "log")
if (place < 0) throw new Error("There is no log to stand in for")
Object.assign(LeanFeatures.ALL[place]!, { register: log })
