export * as LeanAskAnswer from "./answer.js"

import { LeanSecrets } from "../secrets.js"
import type { ReadResult } from "./read.js"
import type { Passage, Source } from "./source.js"
import { LeanAskFiles } from "./sources/files.js"

export interface Result {
  readonly source: Source
  /** What the source found, before it was read. */
  readonly passages: readonly Passage[]
  readonly read: ReadResult
  /** The limit the candidates were held against. */
  readonly unsure: number
  readonly notSearched: readonly string[]
}

const MOST = 3
const NAMED = 10
const LONG = 2_000

/** Reasons that leave out one file and not a part of the search. */
const SKIPPED = [LeanAskFiles.REFUSED, LeanAskFiles.SECRET, LeanAskFiles.OUTSIDE, "binary", "not a file", "not there"]

/** The first ones by name, then how many more. */
const some = (list: readonly string[]) => [
  ...list.slice(0, NAMED),
  ...(list.length > NAMED ? [`and ${list.length - NAMED} more`] : []),
]

/** Rounded down, so that a weight never looks as if it had reached a limit. */
const weight = (value: number) => (Math.floor(value * 100 + 1e-9) / 100).toFixed(2)

/** A long line around the place with the most different words of the question. */
function shorten(line: string, words: readonly string[]) {
  if (line.length <= LONG) return line
  const hits = words.length ? [...line.matchAll(new RegExp(words.join("|"), "giu"))] : []
  const held = new Map<string, number>()
  let [first, best, start, end] = [0, 0, 0, 0]
  hits.forEach((hit, index) => {
    const word = hit[0].toLowerCase()
    held.set(word, (held.get(word) ?? 0) + 1)
    while (hit.index + word.length - hits[first]!.index > LONG && first < index) {
      const gone = hits[first++]![0].toLowerCase()
      const left = held.get(gone)! - 1
      if (left) held.set(gone, left)
      else held.delete(gone)
    }
    if (held.size > best) [best, start, end] = [held.size, hits[first]!.index, hit.index + word.length]
  })
  const from = Math.max(0, Math.min(Math.floor((start + end - LONG) / 2), line.length - LONG))
  return `${line.slice(from, from + LONG).toWellFormed()} [cut: characters ${from + 1} to ${from + LONG} of ${line.length}]`
}

/** The lines as they stand in the source, each with its number. */
export function passage(found: Passage, words: readonly string[], note = found.note) {
  const lines = found.text.replace(/\n$/, "").split("\n")
  const last = found.firstLine + lines.length - 1
  const numbered = lines.map((line, index) => `${found.firstLine + index}: ${shorten(line, words)}`)
  const secret = lines.flatMap((line, index) => (line.includes(LeanSecrets.REMOVED) ? [found.firstLine + index] : []))
  return [
    `${found.ref}:${found.firstLine}${last > found.firstLine ? `-${last}` : ""}`,
    ...numbered,
    ...(secret.length
      ? [`(${LeanSecrets.REMOVED} stands for a secret taken out of line ${some(secret.map(String)).join(", ")})`]
      : []),
    ...(note ? [`(${note.replaceAll("\n", "; ")})`] : []),
  ].join("\n")
}

/** Whether a part of the search is missing, and not only a file that nobody here may open. */
const missing = (entry: string, wanted: string | undefined) =>
  !SKIPPED.some((why) => entry.endsWith(`: ${why}`) && entry !== `${wanted}: ${why}`)

const list = (title: string, entries: readonly string[]) =>
  entries.length
    ? [
        `${title}:\n${some(entries)
          .map((entry) => `- ${entry}`)
          .join("\n")}`,
      ]
    : []

// [SOT:policy:ask-answer] what is said about a weight; "not found" only about text that was searched
export function render(results: readonly Result[], queries: readonly string[], wanted?: string) {
  const words = LeanAskFiles.words(queries)
  const origin = (result: Result, found: Passage) => result.passages.find((item) => item.ref === found.ref)
  const whole = (result: Result, found: Passage) => (result.source.whole && origin(result, found)) || found
  const show = (title: string, items: readonly { result: Result; passage: Passage; weight?: number }[]) => {
    const seen = new Set<string>()
    return items
      .map((item) => ({
        ...item,
        text: passage(whole(item.result, item.passage), words, origin(item.result, item.passage)?.note),
      }))
      .filter((item) => !seen.has(item.text) && seen.add(item.text))
      .slice(0, MOST)
      .map(
        (item) =>
          `${title}${item.weight === undefined ? "" : `, weight ${weight(item.weight)}`}, source ${item.result.source.name}\n${item.text}`,
      )
  }
  const heavy = <Item extends { readonly weight: number }>(items: readonly Item[]) =>
    items.toSorted((left, right) => right.weight - left.weight)

  const sure = heavy(
    results.flatMap((result) =>
      result.read.kind === "sure" ? [{ result, passage: result.read.passage, weight: result.read.weight }] : [],
    ),
  )
  const unsure = heavy(
    results.flatMap((result) =>
      result.read.kind === "unsure"
        ? result.read.candidates.flatMap((found) => (found.weight >= result.unsure ? [{ result, ...found }] : []))
        : [],
    ),
  )
  const unweighed = results.flatMap((result) =>
    result.read.kind === "not_weighed"
      ? result.read.candidates.map((found, place) => ({ result, place, ...found }))
      : [],
  )
  // The best one of each source before the second one of any.
  const mixed = unweighed.toSorted((left, right) => left.place - right.place)
  // One of several sources may hold nothing at a path; when none does, nobody looked there.
  const empty = (entry: string) => entry === `${wanted}: ${LeanAskFiles.EMPTY}`
  const nowhere = results.every((result) => result.notSearched.some(empty))

  const failed = results.flatMap((result) => [
    ...(result.read.kind === "not_weighed" ? [`${result.source.name}: no decision model answered`] : []),
    ...(result.read.kind === "not_found" ? result.read.notSearched : []),
    ...result.notSearched.filter((entry) => (empty(entry) ? nowhere : missing(entry, wanted))),
  ])
  const skipped = results.flatMap((result) => result.notSearched.filter((entry) => !missing(entry, wanted)))
  // What is missing comes first, so that a long list of refused files cannot hide it.
  const notSearched = list("not searched", [...failed, ...skipped])

  if (sure.length) return [...show("sure", sure), ...notSearched].join("\n\n")
  if (unsure.length) return [...show("unsure", unsure), ...notSearched].join("\n\n")
  if (unweighed.length) return [...show("not weighed", mixed), ...notSearched].join("\n\n")
  const names = results.map((result) => result.source.name).join(", ")
  const searched = results.flatMap((result) => (result.read.kind === "not_found" ? result.read.searched : []))
  return [
    failed.length ? "No answer in what was searched, and a part was not searched." : `not found in: ${names}`,
    ...list("searched", searched),
    ...notSearched,
  ].join("\n\n")
}
