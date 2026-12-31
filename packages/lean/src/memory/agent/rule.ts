export * as LeanMemoryRule from "./rule.js"

import { Option, Schema } from "effect"
import type { Line } from "../../lines.js"
import { hasSecret, redact } from "../../secrets.js"
import type { Category, Proposal, Stored } from "../../services.js"

export type Reason = Extract<Stored, { readonly result: "rejected" }>["reason"]

export const CATEGORIES = [
  "decision",
  "progress",
  "convention",
  "preference",
  "fact",
  "lesson",
  "reference",
] as const satisfies readonly Category[]

/** Only the user's own words make these. */
const PERSONAL: readonly Category[] = ["decision", "preference"]

export const MAX_TEXT = 200
const MAX_QUOTE = 500
const MAX_TAGS = 5

/** What the interface puts in a typed text in place of text that nobody typed. */
const FOREIGN = /\[pasted\]|\[filled in\]/

/** The texts of a line that can be quoted, without secrets; empty for lines that say nothing about the work. */
export function texts(line: Line): Readonly<Record<string, string>> {
  const found = Object.entries(quotable(line)).flatMap(([name, text]) => (text ? [[name, redact(text)] as const] : []))
  return Object.fromEntries(found)
}

function quotable(line: Line): Record<string, string | undefined> {
  // A running action comes again with its result.
  if (line.kind === "user") return { text: line.text }
  if (line.status === "running") return {}
  if (line.kind === "tool") return { input: line.input, output: line.output }
  if (line.kind === "check") return { command: line.command, output: line.output }
  if (line.kind === "agent") return { prompt: line.prompt, result: line.result }
  if (line.kind === "approval") return { action: line.action, resource: line.resource, answer: line.answer }
  if (line.kind === "stop") return { reason: line.reason, limit: line.limit, used: line.used }
  if (line.kind === "system" && line.event === "files_changed") return { files: line.files?.join("\n") }
  return {}
}

/** Whether a quote stands word for word in one text of a line, outside of everything that was pasted or filled in. */
export function holds(line: Line, quote: string) {
  const wanted = quote.trim()
  if (!wanted) return false
  return Object.values(texts(line)).some((text) => text.split(FOREIGN).some((part) => includes(part, wanted)))
}

const WORD = /[\p{L}\p{N}_]/u
const joined = (left: string | undefined, right: string | undefined) =>
  left !== undefined && right !== undefined && WORD.test(left) && WORD.test(right)

function includes(text: string, quote: string, from = 0): boolean {
  const at = text.indexOf(quote, from)
  if (at < 0) return false
  const end = at + quote.length
  // Part of a word is not a word: "not" does not stand in "notes".
  const cut = joined(text[at - 1], quote[0]) || joined(quote.at(-1), text[end])
  return !cut || includes(text, quote, at + 1)
}

const Texts = Schema.Array(Schema.String)
const Raw = Schema.Struct({
  category: Schema.String,
  text: Schema.String,
  why: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
  quote: Schema.String,
  events: Texts,
  files: Schema.optionalKey(Texts),
  tags: Schema.optionalKey(Texts),
})
const decode = Schema.decodeUnknownOption(Raw)

export type Judged = { readonly proposal: Proposal } | { readonly refused: Reason; readonly text: string }

// [SOT:policy:memory-proposal] what the memory agent says is only a claim; the lines decide what becomes a proposal
export function judge(
  value: unknown,
  context: { readonly session: string; readonly lines: readonly Line[]; readonly reach: "project" | "global" },
): Judged {
  const raw = Option.getOrUndefined(decode(value))
  if (!raw) return { refused: "no_source", text: "" }
  const text = raw.text.trim()
  const why = raw.why?.trim() ?? ""
  const quote = raw.quote.trim()
  const refuse = (refused: Reason): Judged => ({ refused, text })
  const category = CATEGORIES.find((item) => item === raw.category)
  if (!category) return refuse("bad_category")
  if ([text, why, quote, ...(raw.files ?? []), ...(raw.tags ?? [])].some((item) => hasSecret(item)))
    return refuse("secret")
  if (text.length > MAX_TEXT || why.length > MAX_TEXT || quote.length > MAX_QUOTE) return refuse("too_long")

  const named = context.lines.filter((line) => raw.events.includes(line.id))
  if (!text || !named.length) return refuse("no_source")
  const holding = named.filter((line) => holds(line, quote))
  if (!holding.length) return refuse("no_quote")
  // One word, such as "yes", stands in too many messages to show what a person said.
  const typed = /\S\s+\S/.test(quote) ? holding.filter((line) => line.kind === "user") : []
  if (!typed.length && PERSONAL.includes(category)) return refuse("no_source")

  // Only words that were quoted exactly count as their source; the wording of a model is the writer's.
  const own = typed.length > 0 && quote.length <= MAX_TEXT
  const checked = text === quote && !why && holding.some(passed)
  const sources = typed.length ? typed : [...holding, ...named.filter((line) => !holding.includes(line))]
  const written = named.flatMap((line) => [
    ...Object.values(texts(line)),
    ...(line.kind === "tool" ? (line.files ?? []) : []),
  ])
  return {
    proposal: {
      category,
      text: own ? quote : text,
      why: own ? "" : why,
      // Text from one project must not reach the others unless the user typed it.
      scope: raw.scope === "global" && context.reach === "global" && own ? "global" : "project",
      trust: own ? "user" : checked ? "check" : "writer",
      session: context.session,
      events: sources.map((line) => line.id),
      quote,
      files: (raw.files ?? []).filter((file) => file && written.some((item) => item.includes(file))),
      tags: (raw.tags ?? []).filter((tag) => tag && tag.length <= 40).slice(0, MAX_TAGS),
      validFrom: sources[0]!.at,
    },
  }
}

/** A check that ran to its end without a failure. */
export const passed = (line: Line) => line.kind === "check" && line.status === "ok" && (line.exit ?? 0) === 0
