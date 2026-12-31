export * as LeanMemoryWriter from "./writer.js"

import { CrossSpawnSpawner } from "@vaxon/util/cross-spawn-spawner"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { Cause, Context, Effect, Layer, Option, Scope, Semaphore } from "effect"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import type { Lean } from "../../lean.js"
import type { Line } from "../../lines.js"
import type { Proposal } from "../../services.js"
import { LeanMemoryMark } from "../store/mark.js"
import { named, progress } from "./progress.js"
import { read as readAnswer, show, write as writePrompt } from "./prompt.js"
import { judge } from "./rule.js"
import type { make as makeSession } from "./session.js"

/** Characters of the log in one question, and how many questions one trigger may cost. The rest waits for the next one. */
const MAX_CHARACTERS = 40_000
const MAX_QUESTIONS = 5

/** Reads the log of a session from where it stopped. One reading at a time in a project, none of them waited for. */
export const make = Effect.fn("LeanMemoryWriter.make")(function* (
  lean: Lean,
  sessions: ReturnType<typeof makeSession>,
) {
  const scope = yield* Scope.Scope
  const spawner = Context.get(yield* Layer.build(LayerNode.compile(CrossSpawnSpawner.node)), ChildProcessSpawner)
  const lane = Semaphore.makeUnsafe(1)
  /** Readings that did not start yet; a later trigger joins one. */
  const waiting = new Map<string, { readonly all: boolean }>()
  /** Up to where finished work was written, so that a failing model does not make the script write it again. */
  const scripted = new Map<string, number>()

  // The id of the source and never the text: the log is read by agents without memory too.
  const refuse = (session: string, reason: string, source: readonly string[] = []) =>
    lean.services.log
      .write({
        kind: "memory",
        session,
        agent: lean.settings().memory.agent,
        name: "memory",
        status: "refused",
        op: "reject",
        facts: [],
        reason,
        ...(source.length ? { detail: `source: ${source.join(", ")}` } : {}),
      })
      .pipe(Effect.asVoid)

  // [SOT:policy:fact-commit] files are true for the commit the project is at, and only while none differs from it
  const propose = Effect.fnUntraced(function* (proposal: Proposal) {
    if (!proposal.files.length || proposal.trust === "writer" || proposal.commit)
      return yield* lean.services.memory.propose(proposal)
    const head = yield* LeanMemoryMark.git(lean, spawner, ["rev-parse", "--verify", "HEAD^{commit}"]).pipe(
      Effect.timeoutOption(LeanMemoryMark.LIMIT_MS),
      Effect.map((output) => Option.getOrUndefined(output)?.trim()),
    )
    const differs = !head || (yield* LeanMemoryMark.compare(lean, spawner, head, [proposal]))[0] !== undefined
    const { commit: _, ...rest } = proposal
    return yield* lean.services.memory.propose(differs ? rest : { ...rest, commit: head })
  })

  const part = Effect.fnUntraced(function* (session: string, all: readonly Line[], lines: readonly Line[]) {
    const memory = lean.services.memory
    const last = lines.at(-1)!.seq
    const unwritten = lines.filter((line) => line.seq > (scripted.get(session) ?? 0))
    const results = yield* Effect.forEach(progress(session, all, unwritten), (proposal) =>
      named(lean, spawner, proposal).pipe(Effect.flatMap(propose)),
    )
    // When nobody could decide, the next trigger proposes it again.
    if (!results.some((item) => item.result === "rejected" && item.reason === "no_decision"))
      scripted.set(session, Math.max(last, scripted.get(session) ?? 0))

    const shown = lines.flatMap((line) => show(line) ?? [])
    if (shown.length) {
      const known = yield* memory.related(shown.join("\n").slice(0, 4_000), lean.settings().memory.candidates)
      const answer = yield* sessions.ask(session, writePrompt(shown, known))
      // The position stays, so the next trigger asks again.
      if (answer === undefined) return false
      const facts = readAnswer(answer)
      if (!facts) yield* refuse(session, "unreadable")
      yield* Effect.forEach(
        facts ?? [],
        (value) => {
          const judged = judge(value, { session, lines, reach: lean.settings().memory.reach })
          if ("refused" in judged)
            return refuse(session, judged.refused, cited(value, lines)).pipe(
              Effect.andThen(memory.reject?.({ session, reason: judged.refused, text: judged.text }) ?? Effect.void),
            )
          return propose(judged.proposal).pipe(Effect.asVoid)
        },
        { discard: true },
      )
    }
    yield* memory.advance(session, last)
    // The store keeps the position when nobody decided; a later part would move it past this one.
    return (yield* memory.position(session)) >= last
  })

  const read = Effect.fn("LeanMemoryWriter.read")(function* (session: string, always: boolean) {
    if (yield* sessions.skipped(session)) return
    const settings = lean.settings().memory
    const all = (yield* lean.services.log.lines(session)).filter((line) => !own(line, settings.agent))
    const from = yield* lean.services.memory.position(session)
    const fresh = all.filter((line) => line.seq > from)
    if (!fresh.length || (!always && fresh.length < settings.triggers.min_new_events)) return
    for (const lines of split(fresh).slice(0, MAX_QUESTIONS)) if (!(yield* part(session, all, lines))) return
  })

  /** Starts a reading and returns at once. `always`: also when only few lines are new. */
  const request = (session: string, always: boolean) =>
    Effect.suspend(() => {
      const joined = waiting.get(session)
      waiting.set(session, { all: always || joined?.all === true })
      if (joined) return Effect.void
      return lane
        .withPermit(
          Effect.suspend(() => {
            const all = waiting.get(session)?.all === true
            waiting.delete(session)
            return read(session, all)
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning("the memory agent could not read a session", { session, cause }),
          ),
          Effect.forkIn(scope),
          Effect.asVoid,
        )
    })

  return { request, forget: (session: string) => void scripted.delete(session) }
})

/** The ids a proposal names of lines that are there; whatever else a model says could be the text itself. */
function cited(proposal: unknown, lines: readonly Line[]) {
  const named = (proposal as { events?: unknown } | null)?.events
  return Array.isArray(named) ? lines.filter((line) => named.includes(line.id)).map((line) => line.id) : []
}

/** Lines about the memory itself are nothing to remember, and would make every reading cause the next one. */
const own = (line: Line, agent: string) =>
  line.agent === agent || line.kind === "memory" || (line.kind === "decision" && line.point.startsWith("memory"))

function split(lines: readonly Line[]) {
  const parts: Line[][] = [[]]
  let size = 0
  for (const line of lines) {
    const length = show(line)?.length ?? 0
    if (size && size + length > MAX_CHARACTERS) {
      parts.push([])
      size = 0
    }
    parts.at(-1)!.push(line)
    size += length
  }
  return parts
}
