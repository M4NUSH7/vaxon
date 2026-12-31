export * as LeanAskRead from "./read.js"

import { Effect } from "effect"
import type { Passage, Weigh } from "./source.js"

export interface ReadInput {
  readonly queries: readonly string[]
  readonly passages: readonly Passage[]
  readonly weigh: Weigh
  readonly sure: number
  readonly unsure: number
  readonly maxBlocks: number
}

export interface Scored {
  readonly passage: Passage
  readonly weight: number
}

export type ReadResult =
  | { readonly kind: "sure"; readonly passage: Passage; readonly weight: number }
  | { readonly kind: "unsure"; readonly candidates: readonly Scored[] }
  | { readonly kind: "not_found"; readonly searched: readonly string[]; readonly notSearched: readonly string[] }
  | { readonly kind: "not_weighed"; readonly candidates: readonly { readonly passage: Passage }[] }

const BATCH = 20
const SIDE = 4
const TOP = 3
const SLACK = 0.1
const EPS = 1e-9

/** Ends of each line, keeping its own line ending. */
function lineEnds(text: string): readonly number[] {
  const ends: number[] = []
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) ends.push(i + 1)
  if (text.length > 0 && ends[ends.length - 1] !== text.length) ends.push(text.length)
  return ends
}

/** Blocks of at most `size` lines, each starting `size - overlap` lines after the one before. */
export function cut(passage: Passage, size = 80, overlap = 10): readonly Passage[] {
  const ends = lineEnds(passage.text)
  const total = ends.length
  if (total === 0) return []
  const step = Math.max(1, size - overlap)
  const blocks: Passage[] = []
  for (let start = 0; start < total; start += step) {
    const end = Math.min(start + size, total)
    const from = start === 0 ? 0 : ends[start - 1]
    blocks.push({
      ref: passage.ref,
      firstLine: passage.firstLine + start,
      text: passage.text.slice(from, ends[end - 1]),
    })
    if (end === total) break
  }
  return blocks
}

const words = (text: string): readonly string[] => text.toLowerCase().match(/\p{L}{3,}/gu) ?? []

const countHits = (terms: ReadonlySet<string>, text: string) => {
  let hits = 0
  for (const word of words(text)) if (terms.has(word)) hits++
  return hits
}

const rangeOf = (passage: Passage) => {
  const count = lineEnds(passage.text).length
  return `${passage.ref}:${passage.firstLine}-${passage.firstLine + Math.max(count, 1) - 1}`
}

interface Block {
  readonly passage: Passage
  readonly hits: number
}

/** Batches of 20 blocks, at most 4 batches side by side; a failed batch is undefined. */
const weighAll = (
  queries: readonly string[],
  blocks: readonly Passage[],
  weigh: Weigh,
): Effect.Effect<readonly (number | undefined)[]> =>
  Effect.gen(function* () {
    const batches: Passage[][] = []
    for (let i = 0; i < blocks.length; i += BATCH) batches.push(blocks.slice(i, i + BATCH))
    const results = yield* Effect.forEach(
      batches,
      (batch) =>
        Effect.suspend(() => weigh(queries, batch)).pipe(
          Effect.map((weights) =>
            batch.map((_, index): number | undefined => {
              const weight = weights[index]
              return typeof weight === "number" && Number.isFinite(weight) ? weight : undefined
            }),
          ),
          Effect.catchCause(() => Effect.succeed(batch.map((): number | undefined => undefined))),
        ),
      { concurrency: SIDE },
    )
    return results.flat()
  })

/** Finds the lines that answer the queries, or says what was not searched. */
export const read = (input: ReadInput): Effect.Effect<ReadResult> =>
  Effect.gen(function* () {
    const terms = new Set<string>()
    for (const query of input.queries) for (const word of words(query)) terms.add(word)

    const allBlocks: Block[] = []
    const eligible: Block[] = []
    for (const passage of input.passages) {
      const blocks = cut(passage).map((block): Block => ({ passage: block, hits: countHits(terms, block.text) }))
      allBlocks.push(...blocks)
      const hitBlocks = blocks.filter((block) => block.hits > 0).length
      if (hitBlocks >= 3) {
        for (const block of blocks) if (block.hits > 0) eligible.push(block)
      } else eligible.push(...blocks)
    }

    const ordered = eligible.toSorted((left, right) => right.hits - left.hits)
    const limit = Math.max(0, Math.floor(input.maxBlocks))
    const chosen = ordered.slice(0, limit)

    const blocks = chosen.map((block) => block.passage)
    const initial = yield* weighAll(input.queries, blocks, input.weigh)

    if (initial.every((weight) => weight === undefined)) {
      if (allBlocks.length === 0) {
        return { kind: "not_found", searched: [], notSearched: [] } satisfies ReadResult
      }
      const candidates = allBlocks
        .toSorted((left, right) => right.hits - left.hits)
        .slice(0, TOP)
        .map((block) => ({ passage: block.passage }))
      return { kind: "not_weighed", candidates } satisfies ReadResult
    }

    const scored: { passage: Passage; weight: number }[] = []
    chosen.forEach((block, index) => {
      const weight = initial[index]
      if (weight !== undefined) scored.push({ passage: block.passage, weight })
    })
    scored.sort((left, right) => right.weight - left.weight)

    const parents = scored.slice(0, TOP)
    const windows: { passage: Passage; parent: number }[] = []
    parents.forEach((parent, index) => {
      for (const window of cut(parent.passage, 12, 4)) windows.push({ passage: window, parent: index })
    })
    const windowWeights = yield* weighAll(
      input.queries,
      windows.map((window) => window.passage),
      input.weigh,
    )
    parents.forEach((parent, index) => {
      let best: { passage: Passage; weight: number } | undefined
      windows.forEach((window, wi) => {
        if (window.parent !== index) return
        const weight = windowWeights[wi]
        if (weight === undefined) return
        if (best === undefined || weight > best.weight) best = { passage: window.passage, weight }
      })
      if (best !== undefined && best.weight >= parent.weight - SLACK - EPS) {
        parent.passage = best.passage
        parent.weight = best.weight
      }
    })
    scored.sort((left, right) => right.weight - left.weight)

    const tight = cut(scored[0].passage, 3, 2)
    const tightWeights = yield* weighAll(input.queries, tight, input.weigh)
    let tightBest: { passage: Passage; weight: number } | undefined
    tight.forEach((passage, index) => {
      const weight = tightWeights[index]
      if (weight === undefined) return
      if (tightBest === undefined || weight > tightBest.weight) tightBest = { passage, weight }
    })
    if (tightBest !== undefined && tightBest.weight >= scored[0].weight - SLACK - EPS) {
      scored[0].passage = tightBest.passage
      scored[0].weight = tightBest.weight
    }
    scored.sort((left, right) => right.weight - left.weight)

    const best = scored[0]
    if (best.weight >= input.sure) {
      return { kind: "sure", passage: best.passage, weight: best.weight } satisfies ReadResult
    }
    if (best.weight >= input.unsure) {
      return {
        kind: "unsure",
        candidates: scored.slice(0, TOP).map((candidate) => ({ ...candidate })),
      } satisfies ReadResult
    }

    const searched: string[] = []
    const notSearched: string[] = []
    const chosenIndex = new Map(chosen.map((block, index) => [block, index]))
    for (const block of allBlocks) {
      const index = chosenIndex.get(block)
      if (index !== undefined && initial[index] !== undefined) searched.push(rangeOf(block.passage))
      else notSearched.push(rangeOf(block.passage))
    }
    return { kind: "not_found", searched, notSearched } satisfies ReadResult
  })
