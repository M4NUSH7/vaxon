export * as LeanAskSource from "./source.js"

import type { Effect } from "effect"

/** Text as it stands in a source: its lines are returned as they are, never written by a model. */
export interface Passage {
  /** Where it is: a path relative to the project, `log:<session>/<line id>` or `memory:<fact id>`. */
  readonly ref: string
  /** Number of the first line of `text` in that place, from 1. */
  readonly firstLine: number
  readonly text: string
  /** What the source left out of the text; it is said with the answer and never weighed. */
  readonly note?: string
}

export interface Found {
  /** The best matches first. */
  readonly passages: readonly Passage[]
  /** What was not searched and why, one line each. "Not found" is never said about these. */
  readonly notSearched: readonly string[]
}

// [SOT:type:ask-source] one place that can hold an answer; a new source is a new file and one line in the list
export interface Source {
  readonly name: string
  /** One sentence, used to route a question: "The answer to this is in <holds>." */
  readonly holds: string
  /** It searches only the text named by a path, so a question without one never goes to it. */
  readonly needsPath?: true
  /** Its passages belong together: the answer holds all of a passage and not only the lines that fit. */
  readonly whole?: true
  /** `queries` are 1 to 4 wordings of one question; `path` narrows the search to one file or folder. */
  readonly find: (queries: readonly string[], path?: string) => Effect.Effect<Found>
}

/** What the caller of the tool may read. A source asks before it opens a file and names a refused one in `notSearched`. */
export interface Access {
  /** The session and agent that ask. */
  readonly session: string
  readonly agent: string
  readonly mayRead: (path: string) => Effect.Effect<boolean>
}

/** The weight, 0 to 1, that a text contains the answer, one per block in the same order; undefined for a block nobody weighed. */
export type Weigh = (
  queries: readonly string[],
  blocks: readonly Passage[],
) => Effect.Effect<readonly (number | undefined)[]>
