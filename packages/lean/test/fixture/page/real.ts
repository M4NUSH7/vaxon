import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { LeanFeatures } from "../../../src/features"
import type { Allowance, Register } from "../../../src/lean"
import type { Proposal } from "../../../src/services"

/** What a test reads back after the features have written through the services. */
export interface Written {
  readonly decision: string
  readonly check: string
  readonly old: string
  readonly current: string
}

const CHECK = "The server listens on port 4000"

/** Writes a decision, a check, and a fact that a stronger source replaces, as the features do. */
const write = (lean: Parameters<Register>[0], session: string) =>
  Effect.gen(function* () {
    const { log, decisions, memory } = lean.services
    const own = { session, agent: "build" }
    const decided = yield* decisions.ask({
      ...own,
      point: "route",
      question: "Which model passes?",
      questionSet: "test/1",
      input: { task: "port" },
      questions: [
        { value: "test/cheap", text: "The cheap model passes." },
        { value: "test/strong", text: "The strong model passes." },
      ],
      rule: { name: "highest weight", choose: (weights) => [...weights].toSorted((a, b) => b[1] - a[1])[0]![0] },
    })
    if (!decided) return yield* Effect.die("nobody decided")
    const run = { ...own, kind: "check", name: "check", command: "bun run check", level: "quick" } as const
    const check = yield* log.write({ ...run, afterLastChange: true, status: "running" })
    yield* log.write({ ...run, id: check, afterLastChange: true, status: "ok", exit: 0, output: CHECK })
    const proposal: Proposal = {
      category: "fact",
      text: `${CHECK}.`,
      why: "The check printed it",
      scope: "project",
      trust: "writer",
      session,
      events: [check],
      quote: "listens on port 4000",
      files: [],
      tags: [],
      validFrom: Date.now(),
    }
    const old = yield* memory.propose(proposal)
    // The same words from a stronger source end the first fact without a question to a model.
    const current = yield* memory.propose({ ...proposal, trust: "check", validFrom: Date.now() })
    if (old.result !== "stored" || current.result !== "stored") return yield* Effect.die({ old, current })
    return { decision: decided.id, check, old: old.id, current: current.id } satisfies Written
  })

/** The features stay as they are; the page only gets a subscription, and a file named `write` starts the writing. */
const place = LeanFeatures.ALL.findIndex((feature) => feature.switch === "observability")
if (place < 0) throw new Error("There is no page to lend a subscription to")
const real = LeanFeatures.ALL[place]!.register
const register: Register = (lean) => {
  const windows: readonly Allowance[] = JSON.parse(process.env.LEAN_TEST_ALLOWANCES ?? "[]")
  const slow = Number(process.env.LEAN_TEST_ALLOWANCES_MS ?? 0)
  const order = path.join(lean.folders.project, "write")
  const wait = Effect.gen(function* () {
    const named = () => (existsSync(order) ? readFileSync(order, "utf8") : "")
    while (!named()) yield* Effect.sleep("50 millis")
    const session = named()
    const written = yield* write(lean, session)
    writeFileSync(`${order}.part`, JSON.stringify(written))
    renameSync(`${order}.part`, `${order}.done`)
  })
  // The same object, because the page is found by it.
  Object.assign(lean, { host: { ...lean.host, allowances: () => Effect.succeed(windows).pipe(Effect.delay(slow)) } })
  return real(lean).pipe(Effect.andThen(Effect.forkScoped(wait)), Effect.asVoid)
}
Object.assign(LeanFeatures.ALL[place]!, { register })
