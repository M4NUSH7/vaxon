export * as LeanKeys from "./index.js"

import type { IntegrationEditor } from "@vaxon/plugin/effect/integration"
import type { ProviderEditor } from "@vaxon/plugin/effect/provider"
import { Effect, Queue, Stream } from "effect"
import type { Lean, Register } from "../lean.js"
import { LeanSecrets } from "../secrets.js"
import { keysIn, removed, type Known } from "./rule.js"

// [SOT:seam:configured-keys] the keys in the settings of the providers, known to `redact` until the scope ends
export const configured = Effect.fnUntraced(function* (lean: Lean) {
  const seen: { providers?: ProviderEditor } = {}
  // Reads only. After a rebuild the editor holds what every part added, also those registered after this one.
  yield* lean.ctx.provider.transform((editor) => void (seen.providers = editor)).pipe(Effect.orDie)

  const read: { from?: ProviderEditor; values: readonly string[] } = { values: [] }
  /** Every text that is cleaned asks for the keys, so one rebuild is read once. */
  const values = () => {
    if (read.from === seen.providers) return read.values
    const records = seen.providers?.list() ?? []
    // A key can also be set for one model or one of its variants.
    const listed = records.flatMap((item) => [...item.models.values()])
    read.values = [
      ...records.map((item) => item.provider),
      ...listed,
      ...listed.flatMap((model) => model.variants),
    ].flatMap((item) => [...keysIn(item.settings), ...keysIn(item.headers)])
    read.from = seen.providers
    return read.values
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => LeanSecrets.remember(values)),
    (forget) => Effect.sync(forget),
  )
  return { list: () => seen.providers?.list() ?? [], values }
})

// [SOT:feature:keys] what a started program may not see: provider keys and everything that looks like a secret
export const register: Register = Effect.fnUntraced(function* (lean) {
  const seen: { integrations?: IntegrationEditor } = {}
  // Reads only, like the providers below.
  yield* lean.ctx.integration.transform((editor) => void (seen.integrations = editor)).pipe(Effect.orDie)
  const providers = yield* configured(lean)

  const known = (): Known => {
    const models = new Set(providers.list().map((item) => String(item.provider.integrationID ?? item.provider.id)))
    const variables = (seen.integrations?.list() ?? []).flatMap((item) =>
      (seen.integrations?.method.list(item.id) ?? []).flatMap((method) =>
        method.type === "env" ? method.names.map((name) => ({ name, model: models.has(item.id) })) : [],
      ),
    )
    return {
      model: variables.filter((item) => item.model).map((item) => item.name),
      other: variables.filter((item) => !item.model).map((item) => item.name),
      values: providers.values(),
    }
  }

  const names = yield* Queue.unbounded<{ readonly target: string; readonly removed: readonly string[] }>()
  yield* Stream.fromQueue(names).pipe(
    Stream.runForEach((item) => Effect.logInfo("keys removed from an environment", item)),
    Effect.forkScoped({ startImmediately: true }),
  )
  const logged = new Set<string>()

  yield* lean.provide("keys", {
    clean: (target, env) => {
      const gone = removed(target, env, lean.settings().keep_env, known(), process.platform === "win32")
      const entry = JSON.stringify([target, gone])
      // The same names again say nothing new, and commands start all the time.
      if (gone.length && !logged.has(entry)) {
        logged.add(entry)
        Queue.offerUnsafe(names, { target, removed: gone })
      }
      // Undefined and not only missing: a program that extends another environment has to unset them.
      return { ...env, ...Object.fromEntries(gone.map((name) => [name, undefined])) }
    },
  })
})
