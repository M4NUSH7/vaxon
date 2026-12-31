export * as LeanMarks from "./marks.js"

import type { Context } from "@vaxon/plugin/effect/plugin"
import { Effect } from "effect"
import { LeanSecrets } from "./secrets.js"

/** Marks of one session that wait or were used; older ones are dropped, so nothing grows without end. */
const KEPT = 200

/** What was typed for a message, until the log asks for it. It is only in memory: a restart loses a quote, never adds one. */
export const make = (enabled: () => boolean) => {
  // An id stays after its text was used, so that the same mark cannot count again.
  const sessions = new Map<string, Map<string, string | undefined>>()
  return {
    // A program that has the server's password can call this as well and so forge a mark; no tool and no page can.
    add: (mark: { readonly sessionID: string; readonly messageID: string; readonly text: string }) => {
      if (!enabled() || !mark.text.trim()) return
      const marks = sessions.get(mark.sessionID) ?? new Map<string, string | undefined>()
      sessions.set(mark.sessionID, marks)
      if (marks.has(mark.messageID)) return
      marks.set(mark.messageID, LeanSecrets.redact(mark.text))
      if (marks.size > KEPT) marks.delete(marks.keys().next().value!)
    },
    take: Effect.fnUntraced(function* (ctx: Context, sessionID: string, messageID: string) {
      if (!enabled()) sessions.clear()
      if (sessions.get(sessionID)?.get(messageID) === undefined) return
      const session = yield* ctx.session
        .get({ sessionID: sessionID as never })
        .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
      if (!session || session.parentID !== undefined) return
      const marks = sessions.get(sessionID)
      const text = marks?.get(messageID)
      if (text !== undefined) marks!.set(messageID, undefined)
      return text
    }),
    forget: (sessionID: string) => void sessions.delete(sessionID),
  }
}

export type Marks = ReturnType<typeof make>
