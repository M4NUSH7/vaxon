export * as ScoreTable from "./table.js"

import { Result, Schema, SchemaIssue, SchemaParser } from "effect"
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser"
import { LeanLines } from "../../lines.js"
import { ModelName } from "../../settings.js"
import type { Score } from "../../services.js"

const Text = Schema.String.check(Schema.isPattern(/\S/u))

// [SOT:schema:score-entry] one hand-filled score in `scores.jsonc`; without source, date and version it is not used
const Entry = Schema.Struct({
  model: ModelName,
  value: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  source: Text,
  date: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  version: Text,
  /** Without it the score counts for every kind of task. */
  kind: Schema.optionalKey(LeanLines.TaskKind),
})
export type Entry = typeof Entry.Type

const decode = SchemaParser.decodeUnknownResult(Entry, { errors: "all", onExcessProperty: "error" })
const issues = SchemaIssue.makeFormatterStandardSchemaV1()

export interface Table {
  readonly entries: readonly Entry[]
  /** What was refused and why. */
  readonly problems: readonly string[]
}

export function read(text: string): Table {
  const errors: ParseError[] = []
  const file = parse(text, errors, { allowTrailingComma: true }) as { scores?: unknown } | undefined
  if (errors.length)
    return { entries: [], problems: [`not valid JSON: ${printParseErrorCode(errors[0].error)} at ${errors[0].offset}`] }
  if (!Array.isArray(file?.scores)) return { entries: [], problems: [`no list named "scores"`] }
  const decoded = file.scores.map((item) => decode(item))
  return {
    entries: decoded.flatMap((result) => (Result.isSuccess(result) ? [result.success] : [])),
    problems: decoded.flatMap((result, index) => {
      if (Result.isSuccess(result)) return []
      const why = issues(result.failure).issues
        .map((issue) => {
          const path = (issue.path ?? []).map((part) => (typeof part === "object" ? part.key : part)).map(String)
          return [...path, issue.message].join(": ")
        })
        .join("; ")
      return [`score ${index + 1} is not used: ${why}`]
    }),
  }
}

/** Newest date first; source and version break a tie, so the same table always gives the same answer. */
const newest = (a: Entry, b: Entry) =>
  b.date.localeCompare(a.date) || a.source.localeCompare(b.source) || a.version.localeCompare(b.version)

/**
 * The score of a model for a kind of task. All models are read from one source and version, the one with the newest
 * entry for this kind, because scores of different versions cannot be compared.
 */
export function find(entries: readonly Entry[], model: string, kind: LeanLines.TaskKind): Score | undefined {
  const applying = entries.filter((entry) => entry.kind === undefined || entry.kind === kind).toSorted(newest)
  const inForce = applying[0]
  if (!inForce) return undefined
  const own = applying.filter(
    (entry) => entry.model === model && entry.source === inForce.source && entry.version === inForce.version,
  )
  const found = own.find((entry) => entry.kind === kind) ?? own[0]
  if (!found) return undefined
  return { model, value: found.value, source: found.source, date: found.date, version: found.version }
}
