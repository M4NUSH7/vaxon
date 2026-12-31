export * as LeanAskFiles from "./files.js"

import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { LeanAskClean } from "../clean.js"
import type { Access, Found, Passage } from "../source.js"

export interface Search {
  readonly root: string
  /** Names of the project's files relative to `root`. */
  readonly files: Effect.Effect<readonly string[]>
  readonly queries: readonly string[]
  /** Narrows the search to one file or folder. */
  readonly path?: string
  readonly mayRead: Access["mayRead"]
}

/** A part of a text that may hold the answer, with the words it holds. */
interface Place {
  readonly passage: Passage
  readonly words: readonly string[]
}

/** A file or a log line: all words found in it, and its places. */
export interface Hit {
  readonly words: readonly string[]
  readonly places: readonly Place[]
}

/** How many places a search returns. */
export const BEST = 20
const MAX_BYTES = 5_000_000
const HEAD_BYTES = 8_000
const AT_ONCE = 16
const MAX_LINES = 80
/** Lines shown before the first and after the last hit of a place. */
const AROUND = 10
/** Lines from the first to the last hit of a place. */
const SPAN = MAX_LINES - 2 * AROUND

export const REFUSED = "may not be read"
export const NO_WORDS = "the question has no word of 3 letters or more"
export const EMPTY = "holds no file of this source"
export const OUTSIDE = "outside the project"
export const SECRET = "never opened, it may hold secrets"

/** The different words of all wordings, in lower case. */
export const words = (queries: readonly string[]): readonly string[] => [
  ...new Set(
    queries
      .join("\n")
      .toLowerCase()
      .match(/\p{L}{3,}/gu) ?? [],
  ),
]

export function holds(text: string, wanted: readonly string[]) {
  const lower = text.toLowerCase()
  return wanted.filter((word) => lower.includes(word))
}

/** The best places first. A word found in few of the texts counts more; one in the place itself counts most. */
export function best(hits: readonly Hit[]): readonly Passage[] {
  const texts = new Map<string, number>()
  for (const word of hits.flatMap((hit) => hit.words)) texts.set(word, (texts.get(word) ?? 0) + 1)
  const weigh = (found: readonly string[]) =>
    found.reduce((sum, word) => sum + Math.log(1 + hits.length / (texts.get(word) ?? 1)), 0)
  return hits
    .flatMap((hit) => {
      const whole = weigh(hit.words)
      return hit.places.map((place) => ({ passage: place.passage, score: whole + 2 * weigh(place.words) }))
    })
    .toSorted((a, b) => b.score - a.score)
    .slice(0, BEST)
    .map((place) => place.passage)
}

// [SOT:ask:file-search] the search that the documents and the code share
export const search = (input: Search): Effect.Effect<Found> =>
  Effect.gen(function* () {
    const wanted = words(input.queries)
    if (wanted.length === 0) return { passages: [], notSearched: [`everything: ${NO_WORDS}`] }
    const root = yield* real(input.root)
    if (!root) return { passages: [], notSearched: ["everything: the project folder is not there"] }
    const scope = input.path === undefined ? [""] : yield* narrowed(input.root, root, input.path)
    if (typeof scope === "string") return { passages: [], notSearched: [`${input.path}: ${scope}`] }
    const names = [...new Set((yield* input.files).map(slashed))].filter((name) =>
      scope.some((base) => base === "" || name === base || name.startsWith(`${base}/`)),
    )
    if (names.length === 0 && input.path !== undefined)
      return { passages: [], notSearched: [`${input.path}: ${EMPTY}`] }
    const results = yield* Effect.forEach(names, (name) => look(root, name, wanted, input.mayRead), {
      concurrency: AT_ONCE,
    })
    const hits = results.filter((result) => typeof result !== "string")
    return {
      passages: best(hits),
      notSearched: results.flatMap((result, index) =>
        typeof result === "string" ? [`${names[index]}: ${result}`] : [],
      ),
    }
  })

export const slashed = (name: string) => name.split(path.sep).join("/")

export const real = (file: string) =>
  Effect.tryPromise(() => fs.realpath(file)).pipe(Effect.orElseSucceed(() => undefined))

/** The path of `file` below `root`; nothing when it is outside. */
export function below(root: string, file: string) {
  const relative = path.relative(root, file)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined
  return slashed(relative)
}

/** The names a path stands for, as written and with links followed, or why it is refused. */
const narrowed = (folder: string, root: string, wanted: string) =>
  Effect.gen(function* () {
    const target = path.resolve(folder, wanted)
    const written = below(path.resolve(folder), target)
    const found = yield* real(target)
    if (!found) return written === undefined ? OUTSIDE : "not there"
    const followed = below(root, found)
    if (followed === undefined) return OUTSIDE
    return written === undefined ? [followed] : [written, followed]
  })

export function secret(name: string) {
  const base = path.posix.basename(name).toLowerCase()
  return base.endsWith(".env") || base.startsWith(".env.") || base.endsWith(".pem") || base.endsWith(".key")
}

/** What a file holds, or why it was not searched. Everything that can refuse it comes before it is opened. */
const look = (root: string, name: string, wanted: readonly string[], mayRead: Access["mayRead"]) =>
  Effect.gen(function* () {
    if (secret(name)) return SECRET
    const file = yield* real(path.join(root, name))
    if (!file) return below(root, path.join(root, name)) === undefined ? OUTSIDE : "not there"
    const target = below(root, file)
    if (target === undefined) return OUTSIDE
    if (secret(target)) return SECRET
    for (const asked of new Set([name, target])) if (!(yield* mayRead(asked))) return REFUSED
    const read = yield* Effect.tryPromise(() => content(file)).pipe(
      Effect.orElseSucceed(() => ({ refused: "cannot be read" })),
    )
    if ("refused" in read) return read.refused
    // Before it is cut, because a part of a private key does not look like one.
    return match(name, LeanAskClean.text(read.text), wanted)
  })

export async function content(file: string): Promise<{ readonly text: string } | { readonly refused: string }> {
  const info = await fs.stat(file)
  if (!info.isFile()) return { refused: "not a file" }
  if (info.size > MAX_BYTES) return { refused: "over 5 MB" }
  const handle = await fs.open(file, "r")
  try {
    const bytes = Buffer.alloc(info.size)
    let filled = 0
    while (filled < bytes.length) {
      const end = filled < HEAD_BYTES ? Math.min(HEAD_BYTES, bytes.length) : bytes.length
      const { bytesRead } = await handle.read(bytes, filled, end - filled, filled)
      if (bytesRead === 0) break
      filled += bytesRead
      if (bytes.subarray(0, Math.min(filled, HEAD_BYTES)).includes(0)) return { refused: "binary" }
    }
    return { text: bytes.toString("utf8", 0, filled) }
  } finally {
    await handle.close()
  }
}

function match(name: string, text: string, wanted: readonly string[]): Hit {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const found = lines.map((line) => holds(line, wanted))
  const inText = found.flat()
  const all = [...new Set([...holds(name, wanted), ...inText])]
  if (lines.length === 0 || all.length === 0) return { words: all, places: [] }
  // Only the name fits: the start of the file says best what it is.
  if (inText.length === 0)
    return {
      words: all,
      places: [{ passage: { ref: name, firstLine: 1, text: lines.slice(0, MAX_LINES).join("") }, words: [] }],
    }

  const spans: { first: number; last: number }[] = []
  found.forEach((hit, index) => {
    if (hit.length === 0) return
    const span = spans.at(-1)
    if (span && index - span.last <= 2 * AROUND && index - span.first < SPAN) span.last = index
    else spans.push({ first: index, last: index })
  })

  // Places of one file with the same words weigh the same, so no more than the first ones can be returned.
  const same = new Map<string, number>()
  const places = spans.flatMap((span) => {
    const held = [...new Set(found.slice(span.first, span.last + 1).flat())].toSorted()
    const key = held.join(" ")
    const count = same.get(key) ?? 0
    if (count >= BEST) return []
    same.set(key, count + 1)
    const start = Math.max(0, span.first - AROUND)
    return [
      {
        passage: { ref: name, firstLine: start + 1, text: lines.slice(start, span.last + 1 + AROUND).join("") },
        words: held,
      },
    ]
  })
  return { words: all, places }
}
