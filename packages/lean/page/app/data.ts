import type { Kind, Line, Of, Status } from "../../src/lines"
import type { SessionSummary } from "../../src/services"

export type { Kind, Status }
export type Decision = Of<"decision">
export type Verdict = Decision["outcome"]["verdict"]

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

/** One line of the log as the views show it. */
export interface Event {
  readonly id: string
  readonly session: string
  readonly agent: string
  readonly kind: Kind
  readonly name: string
  readonly detail?: string
  /** Start, in milliseconds since 1970. */
  readonly start: number
  /** Start, in milliseconds after the session began. */
  readonly at: number
  readonly took: number
  readonly status: Status
  readonly input?: string
  readonly output?: string
  /** Everything else worth reading, by name. */
  readonly facts: readonly (readonly [string, string])[]
  readonly costUsd?: number
  readonly tokens: number
  readonly line: Line
}

/** The session the live page follows: the newest one no agent started and that is not the memory agent's. */
export function newest(sessions: readonly SessionSummary[], memory: string | undefined) {
  const own = sessions.filter((session) => session.agent === undefined || session.agent !== memory)
  // When the session that started them is gone, one of a subagent is better than none.
  return own.find((session) => !session.parent) ?? own[0]
}

/** What the view of a session shows: itself and, when no agent started it, all its subagents and theirs. */
export function family(sessions: readonly SessionSummary[], id: string): readonly SessionSummary[] {
  const first = sessions.find((session) => session.id === id)
  if (!first || first.parent) return first ? [first] : []
  const found = new Map([[id, first]])
  // The loop also reaches what it adds itself, so it goes down every level.
  for (const parent of found.keys())
    for (const session of sessions) if (session.parent === parent) found.set(session.id, session)
  return [...found.values()]
}

export interface History {
  readonly session: SessionSummary
  readonly events: readonly Event[]
}

export const isProblem = (status: Status) => status === "failed" || status === "timeout" || status === "refused"

type Text = Pick<Event, "detail" | "input" | "output"> & {
  readonly facts?: readonly (readonly [string, string | undefined])[]
}

const usd = (value: number | undefined) => (value === undefined ? undefined : fmtUsd(value))
const ms = (value: number | undefined) => (value === undefined ? undefined : fmtMs(value))
const list = (values: readonly string[] | undefined) => values?.join(", ") || undefined

/** What each kind of line has to say, as plain text. */
function text(line: Line): Text {
  switch (line.kind) {
    case "user":
      return { detail: line.text.split("\n")[0], input: line.text }
    case "decision":
      return { detail: line.status === "running" ? "waiting for an answer" : `${line.chosen} chosen` }
    case "model":
      return {
        detail: line.error ?? `${line.model}${line.effort ? `#${line.effort}` : ""}`,
        output: line.error,
        facts: [
          ["Model", line.model],
          ["Effort", line.effort],
          ["Purpose", line.purpose.replaceAll("_", " ")],
          [
            "Tokens",
            line.tokens &&
              `${fmtNum(line.tokens.input)} new, ${fmtNum(line.tokens.cacheRead)} read from cache, ${fmtNum(line.tokens.cacheWrite)} written to cache, ${fmtNum(line.tokens.output)} answered, ${fmtNum(line.tokens.reasoning)} reasoning`,
          ],
          ["First token", ms(line.firstTokenMs)],
          ["Paid", usd(line.costUsd)],
          ["List price", usd(line.listUsd)],
          ["Paid by", line.account === "key" ? "a key" : line.account],
          ["Retries", line.retries?.toString()],
          ["Finish", line.finish],
        ],
      }
    case "tool":
      return {
        detail: line.input.split("\n")[0],
        input: line.input,
        output: line.output,
        facts: [
          ["Exit code", line.exit?.toString()],
          ["Time limit", ms(line.limitMs)],
          ["Files", list(line.files)],
          ["Full output", line.outputRef],
        ],
      }
    case "agent":
      return {
        detail: line.child,
        input: line.prompt,
        output: line.result,
        facts: [
          ["Agent", line.child],
          ["Model", line.model],
          ["Agent file", line.agentFile?.path],
        ],
      }
    case "approval":
      return {
        detail: `${line.action} ${line.resource}`,
        facts: [
          ["Action", line.action],
          ["For", line.resource],
          ["Answer", line.answer],
          ["Answered by", line.by],
          ["Waited", ms(line.waitedMs)],
        ],
      }
    case "check":
      return {
        detail: line.command,
        input: line.command,
        output: line.output,
        facts: [
          ["Level", line.level],
          ["Exit code", line.exit?.toString()],
          ["After the last change", line.afterLastChange ? "yes" : "no"],
        ],
      }
    case "memory":
      return {
        detail: `${line.op}${line.facts.length ? `: ${line.facts.join(", ")}` : ""}`,
        facts: [
          ["Facts", list(line.facts)],
          ["Reason", line.reason],
        ],
      }
    case "stop":
      return {
        detail: line.reason,
        facts: [
          ["Limit", line.limit],
          ["Used", line.used],
        ],
      }
    case "feature":
      return {
        detail: `${line.feature}: ${fmtNum(line.before)} to ${fmtNum(line.after)}, ${line.basis}`,
        facts: [
          ["Feature", line.feature],
          ["Before", fmtNum(line.before)],
          ["After", fmtNum(line.after)],
          ["Basis", line.basis],
        ],
      }
    case "system":
      return {
        detail: line.receipt?.verdict ?? line.event.replaceAll("_", " "),
        output: line.receipt?.checks
          .map((check) => `${check.command}: ${check.state.replace("_", " ")}${check.why ? `, ${check.why}` : ""}`)
          .join("\n"),
        facts: [
          ["Why", line.receipt?.why],
          ["Weakened tests", list(line.receipt?.weakened)],
          ["Files", list(line.files)],
          ["Commit", line.git && `${line.git.branch} ${line.git.commit}${line.git.dirty ? ", with changes" : ""}`],
          ["Features on", list(line.features)],
        ],
      }
  }
}

/** Lines in the order they began. An action without an end in a session that has ended did not finish. */
export function events(lines: readonly Line[], now: number): readonly Event[] {
  // Of two that began together the log's own order counts: the number of a line is that of its end.
  const sorted = lines.toSorted((left, right) => left.at - right.at)
  const start = sorted[0]?.at ?? now
  return sorted.map((line) => {
    const own = text(line)
    return {
      id: line.id,
      session: line.session,
      agent: line.agent,
      kind: line.kind,
      name: line.name,
      start: line.at,
      at: line.at - start,
      took: line.took ?? (line.status === "running" ? Math.max(0, now - line.at) : 0),
      status: line.status,
      // The start line of a subagent's session keeps the id of its parent there, which is nothing to read.
      detail: line.kind === "system" && line.event === "start" ? own.detail : (line.detail ?? own.detail),
      input: own.input,
      output: own.output,
      facts: (own.facts ?? []).flatMap(([name, value]) => (value ? [[name, value] as const] : [])),
      costUsd: line.kind === "model" ? line.costUsd : undefined,
      tokens:
        line.kind === "model" && line.tokens
          ? line.tokens.input +
            line.tokens.cacheRead +
            line.tokens.cacheWrite +
            line.tokens.output +
            line.tokens.reasoning
          : 0,
      line,
    }
  })
}

/** Newer lines over older ones: the last state of an action counts. */
export function merge(older: readonly Line[], newer: readonly Line[]): readonly Line[] {
  return [...new Map([...older, ...newer].map((line) => [line.id, line])).values()]
}

export const duration = (list: readonly Event[]) => list.reduce((end, event) => Math.max(end, event.at + event.took), 0)
export const agentNames = (list: readonly Event[]) => [...new Set(list.map((event) => event.agent))]

export interface Saving {
  readonly feature: string
  readonly basis: Of<"feature">["basis"]
  readonly times: number
  readonly before: number
  readonly after: number
}

/** Savings by feature. Counted and estimated ones overlap, so they stay apart and nothing here adds them up. */
export function savings(list: readonly Event[]): readonly Saving[] {
  const found = new Map<string, Saving>()
  for (const { line } of list) {
    if (line.kind !== "feature") continue
    const key = `${line.basis}|${line.feature}`
    const known = found.get(key) ?? { feature: line.feature, basis: line.basis, times: 0, before: 0, after: 0 }
    found.set(key, {
      ...known,
      times: known.times + 1,
      before: known.before + line.before,
      after: known.after + line.after,
    })
  }
  return [...found.values()]
}

export interface Day {
  readonly start: number
  readonly paid: number
  readonly rest: number
}

/** What the model calls of each day cost, the oldest day first; `rest` is the part of the list price that was not paid. */
export function perDay(list: readonly Event[]): readonly Day[] {
  const found = new Map<number, Day>()
  for (const { line } of list) {
    if (line.kind !== "model" || (line.costUsd === undefined && line.listUsd === undefined)) continue
    const start = day(line.at)
    const known = found.get(start) ?? { start, paid: 0, rest: 0 }
    const paid = line.costUsd ?? 0
    found.set(start, { start, paid: known.paid + paid, rest: known.rest + Math.max(0, (line.listUsd ?? 0) - paid) })
  }
  return [...found.values()].toSorted((left, right) => left.start - right.start)
}

export const fmtMs = (value: number) =>
  value < 1000
    ? `${Math.round(value)} ms`
    : value < 60_000
      ? `${(value / 1000).toFixed(1)} s`
      : value < 3_600_000
        ? `${Math.floor(value / 60_000)} min ${Math.floor((value % 60_000) / 1000)} s`
        : `${Math.floor(value / 3_600_000)} h ${Math.floor((value % 3_600_000) / 60_000)} min`
export const fmtUsd = (value: number) =>
  value === 0 ? "$0" : Math.abs(value) < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`
export const fmtNum = (value: number) =>
  Math.abs(value) >= 1e6
    ? `${(value / 1e6).toFixed(1)}M`
    : Math.abs(value) >= 1e4
      ? `${Math.round(value / 1000)}k`
      : value.toLocaleString("en-US")
export const fmtClock = (time: number) => new Date(time).toLocaleTimeString("en-GB")
export const fmtDate = (time: number) => new Date(time).toLocaleDateString("en-GB", { day: "numeric", month: "short" })
/** The start of the day of a time, where the user is. */
export const day = (time: number) => new Date(time).setHours(0, 0, 0, 0)
