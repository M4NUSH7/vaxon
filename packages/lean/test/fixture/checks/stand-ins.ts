import { appendFileSync } from "node:fs"
import { Effect } from "effect"
import { LeanFeatures } from "../../../src/features"
import type { Register } from "../../../src/lean"

/** Notes a line in LEAN_TEST_LOG: what the log gets, each escalation, each idle hook, and what the checks register. */
const note = (value: unknown) => appendFileSync(process.env.LEAN_TEST_LOG!, `${JSON.stringify(value)}\n`)

const log: Register = (lean) =>
  lean
    .provide("log", {
      write: (entry) =>
        Effect.sync(() => {
          note(entry)
          return entry.id ?? ""
        }),
      attempt: () => Effect.void,
      lines: () => Effect.succeed([]),
      sessions: () => Effect.succeed([]),
      attempts: () => Effect.succeed([]),
      live: undefined as never,
      current: () => Effect.succeed({ task: 1, attempt: 1 }),
    })
    .pipe(
      Effect.andThen(
        lean.ctx.session.hook("experimental.idle", () => Effect.sync(() => note({ ran: "experimental.idle" }))),
      ),
      Effect.orDie,
      Effect.asVoid,
    )

const router: Register = (lean) =>
  lean.provide("router", {
    current: () => Effect.succeed(undefined),
    escalate: (session, text) =>
      Effect.sync(() => {
        note({ escalate: session, text })
        return true
      }),
  })

const keys: Register = (lean) =>
  lean.provide("keys", { clean: (_target, env) => ({ ...env, LEAN_TEST_SECRET: undefined }) })

const real = LeanFeatures.ALL.find((item) => item.folder === "checks")!.register
const checks: Register = (lean) => {
  const hook: typeof lean.ctx.session.hook = (name, ...rest) => {
    note({ uses: name })
    return lean.ctx.session.hook(name, ...rest)
  }
  const watched = { ...lean, ctx: { ...lean.ctx, session: { ...lean.ctx.session, hook } } }
  return Effect.sync(() => note({ registered: "checks" })).pipe(Effect.andThen(real(watched)))
}

for (const [folder, register] of [
  ["log", log],
  ["router/attach", router],
  ["keys", keys],
  ["checks", checks],
] as const) {
  const feature = LeanFeatures.ALL.find((item) => item.folder === folder)
  if (!feature) throw new Error(`There is no ${folder} to stand in for`)
  Object.assign(feature, { register })
}
