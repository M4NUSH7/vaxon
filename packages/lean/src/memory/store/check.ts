export * as LeanMemoryCheck from "./check.js"

import type { Line } from "../../lines.js"
import { hasSecret, redact } from "../../secrets.js"
import type { Category, Proposal, Stored, Trust } from "../../services.js"
import { FILLED, PASTED } from "../../typed.js"
import { LeanMemoryWords } from "./words.js"

type Reason = Exclude<Extract<Stored, { readonly result: "rejected" }>["reason"], "no_decision">

const CATEGORIES: Readonly<Record<Category, true>> = {
  decision: true,
  progress: true,
  convention: true,
  preference: true,
  fact: true,
  lesson: true,
  reference: true,
}

/** Which source counts more when two facts contradict each other. */
export const RANK: Readonly<Record<Trust, number>> = { user: 3, check: 2, script: 1, writer: 0 }

const LONGEST = 200
const REJECTED_LONGEST = 1000

// Counted as the database counts, by characters and not by UTF-16 units.
const length = (text: string) => [...text].length

/** Whether a fact says more than its quote; the rest is then the wording of a model. */
const worded = (proposal: Proposal) =>
  LeanMemoryWords.line(proposal.text) !== LeanMemoryWords.line(proposal.quote) || proposal.why.trim() !== ""

/** The proposal in the form it is stored in. */
export const tidy = (proposal: Proposal, now: number): Proposal => ({
  ...proposal,
  trust: proposal.trust === "user" && worded(proposal) ? "writer" : proposal.trust,
  text: LeanMemoryWords.line(proposal.text),
  why: LeanMemoryWords.line(proposal.why),
  quote: proposal.quote.toWellFormed().trim(),
  files: list(proposal.files),
  tags: list(proposal.tags),
  // A fact from the future would win against every later one.
  validFrom: Number.isFinite(proposal.validFrom) ? Math.min(Math.trunc(proposal.validFrom), now) : now,
})
const list = (texts: readonly string[]) => [...new Set(texts.map(LeanMemoryWords.line).filter(Boolean))]

/** What is kept of a refused text. */
export const refusedText = (text: string) =>
  [...redact(LeanMemoryWords.line(redact(text)))].slice(0, REJECTED_LONGEST).join("")

// [SOT:policy:fact-check] why a proposal is refused, judged only by the log and never by what its writer claims
export function refuse(proposal: Proposal, lines: readonly Line[]): Reason | undefined {
  if (!Object.hasOwn(CATEGORIES, proposal.category)) return "bad_category"
  if (!proposal.text || length(proposal.text) > LONGEST || length(proposal.why) > LONGEST) return "too_long"
  const texts = [proposal.text, proposal.why, proposal.quote, proposal.commit ?? "", ...proposal.files, ...proposal.tags]
  if (texts.some((text) => hasSecret(text))) return "secret"
  const named = proposal.events.map((id) => lines.find((line) => line.id === id && line.session === proposal.session))
  if (!named.length || named.includes(undefined) || !Object.hasOwn(RANK, proposal.trust)) return "no_source"
  const quoted = named.filter((line) => line !== undefined && quotes(line, proposal.quote))
  if (!quoted.length) return "no_quote"
  const own = proposal.trust === "user" || proposal.category === "decision" || proposal.category === "preference"
  const typed = quoted.some((line) => line?.kind === "user")
  if (own && !typed) return "no_source"
  // Other projects only get what the user typed, word for word.
  if (proposal.scope === "global" && (!typed || worded(proposal))) return "no_source"
  if (proposal.trust === "check" && !quoted.some((line) => line?.kind === "check" && line.exit === 0)) return "no_source"
  return undefined
}

// Pasted and filled in parts are nobody's words, so a quote has to lie between them.
function quotes(line: Line, quote: string) {
  return spoken(line)
    .flatMap((text) => text.toWellFormed().split(PASTED))
    .flatMap((text) => text.split(FILLED))
    .some((text) => within(text, quote))
}

/** Word for word: a part of a word is no quote. */
function within(text: string, quote: string) {
  if (!/[\p{L}\p{N}]/u.test(quote)) return false
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1))
    if (!cuts(text, at) && !cuts(text, at + quote.length)) return true
  return false
}
const cuts = (text: string, at: number) =>
  /[\p{L}\p{M}\p{N}_]$/u.test(text.slice(Math.max(0, at - 2), at)) && /^[\p{L}\p{M}\p{N}_]/u.test(text.slice(at, at + 2))

/** What a line reports. The memory's own lines are no source, or a fact could prove itself. */
function spoken(line: Line): readonly string[] {
  if (line.kind === "user") return [line.text]
  if (line.kind === "memory" || line.kind === "decision") return []
  const { id, session, agent, parentId, kind, status, ...rest } = line
  return strings(rest)
}
const strings = (value: unknown): readonly string[] =>
  typeof value === "string"
    ? [value]
    : typeof value === "object" && value !== null
      ? Object.values(value).flatMap(strings)
      : []
