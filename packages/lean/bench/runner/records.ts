export * as LeanBenchRecords from "./records.js"

import type { Session } from "@vaxon/schema/session"
import { mkdir, readdir } from "node:fs/promises"
import path from "node:path"
import { Option } from "effect"
import { decode, type Line, type Of, type Tokens } from "../../src/lines.js"

/** A session as the tool's web interface lists it. */
export type Listed = Pick<Session.Info, "id" | "cost" | "tokens" | "model">

/** One answer of a decision model; `usd` is missing when its price is not known. */
export interface Call {
  readonly model: string
  readonly input: number
  readonly output: number
  readonly usd?: number
}

/** A line of the file with the decision calls: the start of a call, and its end with the same `id`. */
export type Noted =
  | { readonly id: string; readonly state: "started" | "failed" }
  | ({ readonly id: string; readonly state: "answered" } & Call)

async function noted(file: string): Promise<Noted[]> {
  const found = Bun.file(file)
  if (!(await found.exists())) return []
  return (await found.text())
    .split("\n")
    .filter(Boolean)
    .map((text) => JSON.parse(text))
}

/** The decision calls a run noted so far that were answered. */
export const calls = async (file: string): Promise<Call[]> =>
  (await noted(file)).filter((line) => line.state === "answered")

/** Whether a decision call began and neither was answered nor failed. */
export async function unanswered(file: string) {
  const lines = await noted(file)
  const ended = new Set(lines.filter((line) => line.state !== "started").map((line) => line.id))
  return lines.some((line) => !ended.has(line.id))
}

export const usd = (decisions: readonly Call[]) => decisions.reduce((total, call) => total + (call.usd ?? 0), 0)

/** The text of each log file of a project folder. */
export async function texts(project: string, tries = 10): Promise<string[]> {
  const folder = path.join(project, ".lean/sessions")
  const files = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return []
    throw error
  })
  const found = await Promise.all(
    files
      .filter((file) => file.endsWith(".jsonl"))
      .sort()
      .map((file) => Bun.file(path.join(folder, file)).text()),
  ).catch((error: NodeJS.ErrnoException) => {
    // The tool renames the file of a session when its title arrives.
    if (error.code === "ENOENT" && tries > 1) return undefined
    throw error
  })
  return found ?? texts(project, tries - 1)
}

/** The log lines of a project folder, the last state of each action. */
export const read = async (project: string) => last(await texts(project))

/** The last state of each action in these log files. */
export function last(files: readonly string[]): Line[] {
  const lines = files.flatMap((text) => text.split("\n")).flatMap((text) => Option.toArray(decode(text)))
  return [...new Map(lines.map((line) => [line.id, line])).values()]
}

const fallback = (line: Of<"model">) => line.purpose === "decision_fallback"

/** Answers to decisions that only the log knows: those of the strong model, and replayed ones at what they once cost. */
function answered(own: ReadonlySet<string>, lines: readonly Line[]): Call[] {
  return lines.flatMap((line) => {
    if (!own.has(line.session)) return []
    if (line.kind === "model" && fallback(line) && line.tokens)
      return [{ model: line.model, ...line.tokens, usd: line.costUsd }]
    if (line.kind === "decision" && line.source === "replay" && line.used)
      return [{ model: line.answeredBy, ...line.used.tokens, usd: line.used.costUsd }]
    return []
  })
}

/** What a run cost, decision calls included. The log knows real money and normal price apart; the engine only the price. */
export function measure(sessions: readonly Listed[], lines: readonly Line[], decisions: readonly Call[] = []) {
  const own = new Set<string>(sessions.map((session) => session.id))
  const calls = lines.filter(
    (line): line is Of<"model"> => line.kind === "model" && own.has(line.session) && !fallback(line),
  )
  const priced = calls.filter((line) => line.costUsd !== undefined)
  const counted = calls.flatMap((line) => (line.tokens ? [line.tokens] : []))
  const price = sessions.reduce((total, session) => total + session.cost, 0)
  const paid = priced.reduce((total, line) => total + line.costUsd!, 0)
  const list = priced.reduce((total, line) => total + (line.listUsd ?? line.costUsd!), 0)
  const all = [...decisions, ...answered(own, lines)]
  const asked = usd(all)
  const tokens = add([
    ...(counted.length
      ? counted
      : sessions.map((session) => ({
          input: session.tokens.input,
          cacheRead: session.tokens.cache.read,
          cacheWrite: session.tokens.cache.write,
          output: session.tokens.output,
          reasoning: session.tokens.reasoning,
        }))),
    ...all.map(({ input, output }) => ({ input, cacheRead: 0, cacheWrite: 0, output, reasoning: 0 })),
  ])
  return {
    costUsd: (priced.length ? paid : price) + asked,
    listUsd: Math.max(list, price) + asked,
    tokens: tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output + tokens.reasoning,
    byType: tokens,
  }
}

/** The models a run called, from its log; without one, the model each session ended on. */
export function called(sessions: readonly Listed[], lines: readonly Line[]): string[] {
  const own = new Set<string>(sessions.map((session) => session.id))
  const logged = lines.flatMap((line) => (line.kind === "model" && own.has(line.session) ? [line.model] : []))
  const kept = sessions.flatMap(({ model }) => (model ? [`${model.providerID}/${model.id}`] : []))
  return [...new Set(logged.length ? logged : kept)]
}

/** The models that answered without a known price, from the log and the decision calls of a run. */
export function unpriced(sessions: readonly Listed[], lines: readonly Line[], decisions: readonly Call[]): string[] {
  const own = new Set<string>(sessions.map((session) => session.id))
  const logged = lines.flatMap((line) => {
    if (line.kind !== "model" || !own.has(line.session)) return []
    // The engine may keep back what a decision of the strong model used; without an error it did answer.
    if (fallback(line) && !line.tokens) return line.status === "timeout" || line.error ? [] : [line.model]
    if (!line.tokens) return []
    const used = Object.values(line.tokens).some((count) => count > 0)
    return used && !line.costUsd && !line.listUsd ? [line.model] : []
  })
  const asked = decisions.filter((call) => call.input + call.output > 0 && !call.usd).map((call) => call.model)
  return [...new Set([...logged, ...asked])]
}

function add(all: readonly Tokens[]): Tokens {
  return all.reduce<Tokens>(
    (total, item) => ({
      input: total.input + item.input,
      cacheRead: total.cacheRead + item.cacheRead,
      cacheWrite: total.cacheWrite + item.cacheWrite,
      output: total.output + item.output,
      reasoning: total.reasoning + item.reasoning,
    }),
    { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
  )
}

/** Keeps the first answer a model gave for each input, so that every later run sees the same one. */
export function remember(stored: ReadonlyMap<string, Of<"decision">>, lines: readonly Line[]) {
  const next = new Map(stored)
  for (const line of lines) {
    if (line.kind !== "decision" || line.source === "replay" || line.source === "rule") continue
    if (!next.has(line.inputHash)) next.set(line.inputHash, line)
  }
  return next
}

/** Writes the stored decisions as a log file of the project, which is where a replay finds them. */
export async function seed(project: string, decisions: readonly Line[]) {
  if (!decisions.length) return
  const folder = path.join(project, ".lean/sessions")
  await mkdir(folder, { recursive: true })
  await Bun.write(path.join(folder, "0000-00-00-replay.jsonl"), jsonl(decisions))
}

export const jsonl = (values: readonly unknown[]) => values.map((value) => `${JSON.stringify(value)}\n`).join("")
