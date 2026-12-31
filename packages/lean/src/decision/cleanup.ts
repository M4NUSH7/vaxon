import type { StorageDomain } from "@vaxon/plugin/effect/storage"
import { isRecord } from "@vaxon/util/record"
import { Effect } from "effect"
import { ANSWER, LINE } from "./chain.js"

const KEEP_MS = 30 * 24 * 60 * 60 * 1000

export const cleanup = (storage: Pick<StorageDomain, "scan" | "remove">, now: number) =>
  Effect.forEach(
    [ANSWER, LINE],
    (prefix) =>
      Effect.gen(function* () {
        let after: string | undefined
        do {
          const page = yield* storage.scan({ prefix, ...(after === undefined ? {} : { after }), limit: 200 })
          yield* Effect.forEach(
            page.entries,
            (entry) => {
              const at = isRecord(entry.value) ? entry.value.at : undefined
              if (typeof at === "number") return at < now - KEEP_MS ? storage.remove(entry.key) : Effect.void
              return prefix === ANSWER ? storage.remove(entry.key) : Effect.void
            },
            { discard: true },
          )
          after = page.next
        } while (after !== undefined)
      }),
    { discard: true },
  )
