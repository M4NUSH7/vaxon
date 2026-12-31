export * as LeanPages from "./pages.js"

import { Effect } from "effect"
import type { Stream } from "effect"
import type { Lean } from "./lean.js"

/** A request for data that the web server has already checked: from this PC and signed in. */
export interface Request {
  readonly method: string
  /** What follows `/api/observability/`. */
  readonly path: string
  readonly query: URLSearchParams
  readonly body: string
}

export interface Answer {
  readonly status?: number
  readonly type: string
  /** A stream is sent as it comes, for live lines. */
  readonly body: string | Uint8Array | Stream.Stream<Uint8Array>
}

export interface Page {
  /** The page itself, without any data: it is sent before the user is signed in. */
  readonly shell: () => Effect.Effect<Answer>
  /** Data for the page; undefined means that there is no such address. */
  readonly data: (request: Request) => Effect.Effect<Answer | undefined>
}

// One process serves the page for every project it has open.
const open = new Map<string, readonly Lean[]>()

/** Projects whose page is switched on, by directory; each open folder of a project is one entry, the oldest first. */
export const projects = (): ReadonlyMap<string, readonly Lean[]> => open

export const add = (directory: string, lean: Lean) =>
  Effect.acquireRelease(
    Effect.sync(() => void open.set(directory, [...(open.get(directory) ?? []), lean])),
    () =>
      Effect.sync(() => {
        const rest = (open.get(directory) ?? []).filter((item) => item !== lean)
        if (rest.length) open.set(directory, rest)
        else open.delete(directory)
      }),
  )
