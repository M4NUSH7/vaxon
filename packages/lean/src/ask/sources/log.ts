export * as LeanAskLog from "./log.js"

import { Effect } from "effect"
import type { Lean } from "../../lean.js"
import type { Line } from "../../lines.js"
import { type Caller, LeanAskAccess } from "../access.js"
import type { Access, Source } from "../source.js"
import { LeanAskFiles } from "./files.js"

const SESSIONS = 50

export const log = (lean: Pick<Lean, "services" | "ctx">, access: Access): Source => ({
  name: "log",
  holds: "what happened in earlier and current sessions: messages, tool calls, failures, checks, decisions and cost",
  find: (queries, path) =>
    Effect.gen(function* () {
      const service = lean.services.log
      const all = (yield* service.sessions()).toSorted((a, b) => b.startedAt - a.startedAt)
      const parts = queries.flatMap((query) => query.split(/[^\p{L}\p{N}_-]+/u))
      const named = all.filter((session) => parts.includes(session.id))
      const ids = new Set(named.map((session) => session.id))
      const wanted = LeanAskFiles.words(ids.size === 0 ? queries : parts.filter((part) => !ids.has(part)))
      if (wanted.length === 0 && named.length === 0)
        return { passages: [], notSearched: [`log: ${LeanAskFiles.NO_WORDS}`] }

      const memory = yield* LeanAskAccess.remembers(lean, {
        sessionID: access.session as Caller["sessionID"],
        agent: access.agent as Caller["agent"],
      })
      // Counted whatever was asked, so that the number says nothing about their words.
      let held = 0
      const chosen = (named.length > 0 ? named : all).slice(0, SESSIONS)
      const left = (named.length > 0 ? named : all).length - chosen.length
      const notSearched: string[] = []
      const hits: LeanAskFiles.Hit[] = []
      const about = path === undefined ? "" : plain(path)
      for (const session of chosen) {
        if (!(yield* access.mayRead(`.lean/${session.file}`))) {
          notSearched.push(`log:${session.id}: ${LeanAskFiles.REFUSED}`)
          continue
        }
        for (const found of yield* service.lines(session.id)) {
          const line = memory ? found : withoutMemory(found)
          if (line !== found) held++
          if (!line) continue
          // The call that asks holds every word of the question and never the answer.
          if (line.kind === "tool" && line.name === "ask" && line.status === "running") continue
          const { text, note } = yield* shown(line, access)
          if (!text.replaceAll("\\", "/").includes(about)) continue
          const words = LeanAskFiles.holds(text, wanted)
          // A question that is only the id of a session asks for all of it.
          if (words.length === 0 && wanted.length > 0) continue
          hits.push({
            words,
            places: [
              { passage: { ref: `log:${session.id}/${line.id}`, firstLine: 1, text, ...(note && { note }) }, words },
            ],
          })
        }
      }
      if (left > 0) notSearched.push(`log: ${left} older sessions`)
      if (held > 0) notSearched.push(`log: ${held} lines with what the memory said: this agent has no memory`)
      return { passages: LeanAskFiles.best(hits), notSearched }
    }),
})

/** An answer of `ask` that may come from the memory: a place in it or in the log, or a middle that was cut away. */
const FROM_MEMORY = /^(?:memory|log):\S+:\d+(?:-\d+)?$|^\[\.\.\.\]$/m

/** The line about facts that a message of the user may get. */
const HINT = /\n*^Memory already holds: .* Read with ask refs \[[^\]\n]*\]\.$/gm

// [SOT:policy:ask-log-memory] a line as an agent without memory may see it; nothing when all of it is the memory's
function withoutMemory(line: Line): Line | undefined {
  if (line.kind === "memory") return
  if (line.kind === "user") {
    const text = line.text.replace(HINT, "")
    return text === line.text ? line : { ...line, text }
  }
  if (line.kind !== "tool") return line
  if (line.name === "memory" || (line.name === "ask" && FROM_MEMORY.test(line.output ?? ""))) return
  return line
}

/** Tools whose input holds the text of a file. */
const WRITERS: readonly string[] = ["write", "edit", "patch"]

// [SOT:policy:ask-log] the output of a tool can hold a file that whoever asks may not read, so it is shown only when that is known
const shown = Effect.fnUntraced(function* (line: Line, access: Access) {
  const whole = { text: readable(line), note: "" }
  if (line.kind !== "tool" || (line.agent === access.agent && line.session === access.session)) return whole
  const files = line.files ?? []
  const may = yield* Effect.forEach(files, (file) => access.mayRead(file))
  if (files.length > 0 && may.every(Boolean)) return whole
  // The reason of a failure repeats the output.
  const { output, detail, ...rest } = line
  const input = WRITERS.includes(line.name) && line.input !== ""
  const left = [...(output || detail ? ["output"] : []), ...(input ? ["input"] : [])]
  return {
    text: readable(input ? { ...rest, input: "" } : rest),
    note: left.map((name) => `${name}: not shown, it may hold a file that this agent may not read`).join("\n"),
  }
})

/** A path as it stands in the text of a line. */
const plain = (path: string) =>
  path
    .replaceAll("\\", "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "")
    .replace(/^\.$/, "")

type Row = readonly [string, string | number | readonly string[] | undefined]

function readable(line: Line) {
  const rows: readonly Row[] = [
    ["kind", line.kind],
    ["name", line.name],
    ["status", line.status],
    ["agent", line.agent],
    ["at", new Date(line.at).toISOString()],
    ["detail", line.detail],
    ...fields(line),
  ]
  return rows
    .flatMap(([name, value]) => {
      const text = typeof value === "object" ? value.join(", ") : value
      return text === undefined || text === "" ? [] : [`${name}: ${text}`]
    })
    .join("\n")
}

const dollars = (value: number | undefined) => (value === undefined ? undefined : `${value} USD`)

/** The fields of a kind that a person can read: no hashes, no ids of the engine. */
function fields(line: Line): readonly Row[] {
  switch (line.kind) {
    case "user":
      return [["text", line.text]]
    case "model":
      return [
        ["purpose", line.purpose],
        ["model", line.model],
        ["effort", line.effort],
        ["tokens", line.tokens && Object.entries(line.tokens).map(([name, count]) => `${name} ${count}`)],
        ["cost", dollars(line.costUsd)],
        ["list price", dollars(line.listUsd)],
        ["retries", line.retries],
        ["finish", line.finish],
        ["error", line.error],
      ]
    case "tool":
      return [
        ["input", line.input],
        ["exit", line.exit],
        ["files", line.files],
        ["output", line.output],
      ]
    case "decision":
      return [
        ["point", line.point],
        ["question", line.question],
        [
          "options",
          line.options.map(
            (option) => `${option.value} ${option.weight}${option.excluded ? ` (excluded: ${option.excluded})` : ""}`,
          ),
        ],
        ["answered by", line.answeredBy],
        ["source", line.source],
        ["rule", line.rule],
        ["chosen", line.chosen],
        ["outcome", because(line.outcome)],
      ]
    case "agent":
      return [
        ["child", line.child],
        ["model", line.model],
        ["prompt", line.prompt],
        ["result", line.result],
      ]
    case "approval":
      return [
        ["action", line.action],
        ["resource", line.resource],
        ["answer", line.answer],
        ["by", line.by],
      ]
    case "check":
      return [
        ["command", line.command],
        ["level", line.level],
        ["exit", line.exit],
        ["output", line.output],
      ]
    case "memory":
      return [
        ["op", line.op],
        ["facts", line.facts],
        ["reason", line.reason],
      ]
    case "stop":
      return [
        ["reason", line.reason],
        ["limit", line.limit],
        ["used", line.used],
      ]
    case "feature":
      return [
        ["feature", line.feature],
        ["before", line.before],
        ["after", line.after],
        ["basis", line.basis],
      ]
    case "system":
      return [
        ["event", line.event],
        ["harness", line.harness],
        ["git", line.git && `${line.git.branch} ${line.git.commit}${line.git.dirty ? " with changes" : ""}`],
        ["agents", line.agents?.map((agent) => agent.name)],
        ["skills", line.skills?.map((skill) => skill.name)],
        ["features", line.features],
        ["files", line.files],
        ["verdict", line.receipt && because(line.receipt)],
        [
          "checks",
          line.receipt?.checks.map((check) => `${check.command} ${check.state}${check.why ? ` (${check.why})` : ""}`),
        ],
        ["weakened", line.receipt?.weakened],
      ]
  }
}

const because = (result: { readonly verdict: string; readonly why?: string }) =>
  result.why ? `${result.verdict}, ${result.why}` : result.verdict
