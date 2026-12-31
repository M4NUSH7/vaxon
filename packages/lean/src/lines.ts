export * as LeanLines from "./lines.js"

import { Schema } from "effect"

const optional = Schema.optionalKey

export const VERSION = 1

export const Status = Schema.Literals(["running", "ok", "failed", "timeout", "refused"])
export type Status = typeof Status.Type

export const Verdict = Schema.Literals(["PROVEN", "CHECKED", "UNPROVEN"])
export type Verdict = typeof Verdict.Type

export const TaskKind = Schema.Literals(["fix", "feature", "refactor", "question", "docs", "explore", "review"])
export type TaskKind = typeof TaskKind.Type

export const Tokens = Schema.Struct({
  input: Schema.Finite,
  cacheRead: Schema.Finite,
  cacheWrite: Schema.Finite,
  output: Schema.Finite,
  reasoning: Schema.Finite,
})
export type Tokens = typeof Tokens.Type

/** Fields of every line. An action has a line when it starts and one with the same `id` when it ends; the last one counts. */
export const Common = {
  v: Schema.Literal(VERSION),
  id: Schema.String,
  seq: Schema.Int,
  session: Schema.String,
  /** Which message of the user in this session, from 1. */
  task: Schema.Int,
  /** Which try at this task, from 1. */
  attempt: Schema.Int,
  agent: Schema.String,
  parentId: optional(Schema.String),
  name: Schema.String,
  detail: optional(Schema.String),
  /** Start in milliseconds since 1970. */
  at: Schema.Finite,
  /** Duration in milliseconds; missing while it runs. */
  took: optional(Schema.Finite),
  status: Status,
}

/** Only text that a person sent: never a prompt of the tool itself, of a subagent, or of unclear origin. */
export const User = Schema.Struct({
  ...Common,
  kind: Schema.Literal("user"),
  /** The message with secrets removed. */
  text: Schema.String,
})

export const Model = Schema.Struct({
  ...Common,
  kind: Schema.Literal("model"),
  purpose: Schema.Literals(["work", "title", "summary", "cache_warming", "memory", "decision_fallback"]),
  model: Schema.String,
  effort: optional(Schema.String),
  requestHash: optional(Schema.String),
  systemHash: optional(Schema.String),
  toolsHash: optional(Schema.String),
  firstTokenMs: optional(Schema.Finite),
  tokens: optional(Tokens),
  /** Real money. */
  costUsd: optional(Schema.Finite),
  /** The normal price, also when a subscription paid. */
  listUsd: optional(Schema.Finite),
  account: optional(Schema.Literals(["key", "subscription"])),
  retries: optional(Schema.Int),
  finish: optional(Schema.String),
  error: optional(Schema.String),
})

export const Tool = Schema.Struct({
  ...Common,
  kind: Schema.Literal("tool"),
  /** Exact, with secrets removed. */
  input: Schema.String,
  output: optional(Schema.String),
  /** Where the engine keeps the full text. */
  outputRef: optional(Schema.String),
  exit: optional(Schema.Int),
  limitMs: optional(Schema.Finite),
  files: optional(Schema.Array(Schema.String)),
})

export const Point = Schema.Literals(["route", "subagent", "memory_read", "memory_write", "ask_route", "ask_read"])
export type Point = typeof Point.Type

export const Option = Schema.Struct({
  value: Schema.String,
  weight: Schema.Finite,
  costUsd: optional(Schema.Finite),
  /** Why this option was removed before the choice. */
  excluded: optional(Schema.String),
})
export type Option = typeof Option.Type

export const Asked = Schema.Struct({
  model: Schema.String,
  ms: Schema.Finite,
  result: Schema.Literals(["ok", "timeout", "error", "invalid"]),
})
export type Asked = typeof Asked.Type

export const Outcome = Schema.Struct({
  verdict: Schema.Literals(["right", "wrong", "open"]),
  why: optional(Schema.String),
  /** The line that proves it. */
  id: optional(Schema.String),
})
export type Outcome = typeof Outcome.Type

export const Source = Schema.Literals(["decision", "strong", "rule", "replay"])
export type Source = typeof Source.Type

export const Decision = Schema.Struct({
  ...Common,
  kind: Schema.Literal("decision"),
  point: Point,
  question: Schema.String,
  questionSet: Schema.String,
  inputHash: Schema.String,
  options: Schema.Array(Option),
  attempts: Schema.Array(Asked),
  answeredBy: Schema.String,
  source: Source,
  rule: Schema.String,
  chosen: Schema.String,
  outcome: Outcome,
  used: optional(Schema.Struct({ tokens: Tokens, costUsd: optional(Schema.Finite) })),
})

export const Agent = Schema.Struct({
  ...Common,
  kind: Schema.Literal("agent"),
  child: Schema.String,
  agentFile: optional(Schema.Struct({ path: Schema.String, hash: Schema.String })),
  prompt: Schema.String,
  result: optional(Schema.String),
  model: optional(Schema.String),
})

export const Approval = Schema.Struct({
  ...Common,
  kind: Schema.Literal("approval"),
  action: Schema.String,
  resource: Schema.String,
  waitedMs: optional(Schema.Finite),
  answer: optional(Schema.String),
  by: optional(Schema.Literals(["user", "rule", "automatic"])),
})

export const Check = Schema.Struct({
  ...Common,
  kind: Schema.Literal("check"),
  command: Schema.String,
  level: Schema.Literals(["quick", "full"]),
  exit: optional(Schema.Int),
  afterLastChange: Schema.Boolean,
  output: optional(Schema.String),
})

export const Memory = Schema.Struct({
  ...Common,
  kind: Schema.Literal("memory"),
  op: Schema.Literals(["find", "propose", "accept", "reject", "replace"]),
  facts: Schema.Array(Schema.String),
  reason: optional(Schema.String),
})

export const Stop = Schema.Struct({
  ...Common,
  kind: Schema.Literal("stop"),
  reason: Schema.Literals(["done", "limit", "timeout", "interrupted", "error", "crash"]),
  limit: optional(Schema.String),
  used: optional(Schema.String),
})

export const Feature = Schema.Struct({
  ...Common,
  kind: Schema.Literal("feature"),
  feature: Schema.String,
  before: Schema.Finite,
  after: Schema.Finite,
  basis: Schema.Literals(["counted", "estimated"]),
})

export const Git = Schema.Struct({ branch: Schema.String, commit: Schema.String, dirty: Schema.Boolean })
const Hashed = Schema.Struct({ name: Schema.String, hash: Schema.String })

export const ReceiptEntry = Schema.Struct({
  command: Schema.String,
  level: Schema.Literals(["quick", "full"]),
  state: Schema.Literals(["passed", "failed", "timeout", "not_run"]),
  exit: optional(Schema.Int),
  why: optional(Schema.String),
})

/** What was checked after the last change of a task, and what was not. */
export const Receipt = Schema.Struct({
  verdict: Verdict,
  checks: Schema.Array(ReceiptEntry),
  /** Test files that were removed or weakened. */
  weakened: Schema.Array(Schema.String),
  why: optional(Schema.String),
})
export type Receipt = typeof Receipt.Type

export const System = Schema.Struct({
  ...Common,
  kind: Schema.Literal("system"),
  event: Schema.Literals(["start", "end", "receipt", "compaction", "config", "files_changed"]),
  harness: optional(Schema.String),
  configHash: optional(Schema.String),
  /** The settings in force, without secrets. */
  settings: optional(Schema.Unknown),
  git: optional(Git),
  agents: optional(Schema.Array(Hashed)),
  skills: optional(Schema.Array(Hashed)),
  features: optional(Schema.Array(Schema.String)),
  receipt: optional(Receipt),
  files: optional(Schema.Array(Schema.String)),
})

// [SOT:schema:session-log] one line of `.lean/sessions/<date>-<title>.jsonl`
export const Line = Schema.Union([User, Decision, Model, Tool, Agent, Approval, Check, Memory, Stop, Feature, System])
export type Line = typeof Line.Type
export type Kind = Line["kind"]
export type Of<K extends Kind> = Extract<Line, { readonly kind: K }>

/** What a feature hands over; the log adds the version, the place in the session, and the task when it is missing. */
export type Entry<K extends Kind = Kind> = K extends Kind
  ? Omit<Of<K>, "v" | "seq" | "id" | "task" | "attempt" | "at"> & Partial<Pick<Of<K>, "id" | "task" | "attempt" | "at">>
  : never

export const KINDS = [
  "user",
  "decision",
  "model",
  "tool",
  "agent",
  "approval",
  "check",
  "memory",
  "stop",
  "feature",
  "system",
] as const satisfies readonly Kind[]

/** Reads one line of a file; a line that was cut off by a crash is no line. */
export const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Line))
