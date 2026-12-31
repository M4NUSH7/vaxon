export * as LeanLogStore from "./store.js"

import { randomUUID } from "node:crypto"
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs"
import path from "node:path"
import { Option } from "effect"
import { LeanFolder } from "../folder.js"
import { LeanLines } from "../lines.js"
import { LeanSecrets } from "../secrets.js"
import type { Attempt, SessionSummary } from "../services.js"
import { LeanSql } from "../sql.js"
import { LeanSqlite, type Connection } from "../sqlite.js"

export interface Options {
  /** The `.lean` folder of the project. */
  readonly folder: LeanFolder.Folder
  /** Called when something could not be written or read; the session goes on. */
  readonly warn: (message: string, cause: unknown) => void
}

/** The folder for a store; the user is told when it was not theirs. */
export const own = LeanFolder.open

const INDEX = "index.db"
const HISTORY = "attempts.jsonl"

type Line = LeanLines.Line

/** What a file was when its lines were read. */
interface Stamp {
  readonly size: number
  readonly time: number
}

interface Session {
  readonly id: string
  /** Path below the folder, with forward slashes. */
  file?: string
  /** Missing as long as nothing was read from a file or written to one. */
  stamp?: Stamp
  seq: number
  lines: Map<string, Line>
  task: number
  attempt: number
  /** Whether the session already has a message of the user that was worked on. */
  worked: boolean
}

/** Removes secrets from every text of a value. */
export function clean<A>(value: A, known = LeanSecrets.knownSecrets(process.env)): A {
  if (typeof value === "string") return LeanSecrets.redact(value, known) as A
  if (Array.isArray(value)) return value.map((item) => clean(item, known)) as A
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, clean(item, known)]),
  ) as A
}

const slug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .slice(0, 60)
    .replace(/^-+|-+$/g, "") || "session"

const day = (at: number) => {
  const date = new Date(at)
  const two = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
}

const texts = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [])

/** The last state of each action of a session file, in the order the actions began. */
function fold(rows: readonly string[]) {
  const lines = new Map<string, Line>()
  for (const row of rows) {
    const line = Option.getOrUndefined(LeanLines.decode(row))
    if (line) lines.set(line.id, line)
  }
  return lines
}

function counted(lines: Map<string, Line>) {
  const all = [...lines.values()]
  const task = all.reduce((most, line) => Math.max(most, line.task), 1)
  return {
    task,
    seq: all.reduce((most, line) => Math.max(most, line.seq), 0),
    attempt: all.reduce((most, line) => (line.task === task ? Math.max(most, line.attempt) : most), 1),
    worked: all.some((line) => line.kind === "model" && line.purpose === "work"),
  }
}

export function summary(id: string, file: string, lines: readonly Line[]): SessionSummary {
  const system = lines.filter((line) => line.kind === "system")
  const start = system.find((line) => line.event === "start")
  const receipt = system.findLast((line) => line.event === "receipt")?.receipt
  const models = lines.filter((line) => line.kind === "model")
  const total = (read: (line: (typeof models)[number]) => number | undefined) =>
    models.reduce((sum, line) => sum + (read(line) ?? 0), 0)
  const startedAt = start?.at ?? lines[0]?.at ?? Date.now()
  const endedAt = lines.reduce((latest, line) => Math.max(latest, line.at + (line.took ?? 0)), startedAt)
  return {
    id,
    // The start line of a subagent's session names the session that started it.
    ...(start?.detail ? { parent: start.detail } : {}),
    ...(start ? { agent: start.agent } : {}),
    file,
    title: start?.name ?? "session",
    startedAt,
    durationMs: endedAt - startedAt,
    ...(start?.git ? { branch: start.git.branch, commit: start.git.commit } : {}),
    configHash: start?.configHash ?? "",
    harness: start?.harness ?? "",
    costUsd: total((line) => line.costUsd),
    listUsd: total((line) => line.listUsd),
    tokens: total(
      (line) =>
        line.tokens &&
        line.tokens.input +
          line.tokens.cacheRead +
          line.tokens.cacheWrite +
          line.tokens.output +
          line.tokens.reasoning,
    ),
    agents: lines.filter((line) => line.kind === "agent").length,
    failures: lines.filter((line) => line.kind !== "stop" && line.status === "failed").length,
    timeouts: lines.filter((line) => line.status === "timeout").length,
    ...(receipt ? { receipt: receipt.verdict } : {}),
  }
}

export function make(options: Options) {
  const sessions = new Map<string, Session>()
  const folder = options.folder
  let database: { readonly connection: Connection; readonly file: string | undefined } | undefined
  /** Files whose session has another file that is in the index. */
  const strays = new Set<string>()

  const attemptText = (text: string) => {
    try {
      return JSON.parse(text) as Attempt
    } catch {
      return undefined
    }
  }

  function stampOf(name: string): Stamp | undefined {
    const info = LeanFolder.look(folder.file(name))
    return info?.isFile() ? { size: info.size, time: info.mtimeMs } : undefined
  }

  /** The session files, without links. */
  function names() {
    if (!folder.has("sessions")) return []
    const directory = folder.file("sessions")
    return readdirSync(directory)
      .filter((name) => name.endsWith(".jsonl") && LeanFolder.look(path.join(directory, name))?.isFile())
      .map((name) => `sessions/${name}`)
  }

  /** Returns how many bytes it added. */
  function append(name: string, text: string) {
    const file = folder.file(name)
    const before = existsSync(file) ? readFileSync(file, "utf8") : ""
    // A crash can leave half a line at the end, which must not swallow the next one.
    const added = `${before && !before.endsWith("\n") ? "\n" : ""}${text}\n`
    appendFileSync(file, added, { mode: 0o600 })
    return Buffer.byteLength(added)
  }

  function saveSession(connection: Connection, row: SessionSummary) {
    connection.run(
      `INSERT INTO sessions (id, file, title, started_at, duration_ms, branch, git_commit, config_hash, harness, cost_usd,
         list_usd, tokens, agents, failures, timeouts, receipt, parent, agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET file = excluded.file, title = excluded.title, started_at = excluded.started_at,
         duration_ms = excluded.duration_ms, branch = excluded.branch, git_commit = excluded.git_commit,
         config_hash = excluded.config_hash, harness = excluded.harness, cost_usd = excluded.cost_usd,
         list_usd = excluded.list_usd, tokens = excluded.tokens, agents = excluded.agents,
         failures = excluded.failures, timeouts = excluded.timeouts, receipt = excluded.receipt,
         parent = excluded.parent, agent = excluded.agent`,
      row.id,
      row.file,
      row.title,
      Math.round(row.startedAt),
      row.durationMs === undefined ? null : Math.round(row.durationMs),
      row.branch ?? null,
      row.commit ?? null,
      row.configHash,
      row.harness,
      row.costUsd,
      row.listUsd,
      Math.round(row.tokens),
      row.agents,
      row.failures,
      row.timeouts,
      row.receipt ?? null,
      row.parent ?? null,
      row.agent ?? null,
    )
  }

  function saveDecision(connection: Connection, line: LeanLines.Of<"decision">) {
    const attempt = connection.all(
      "SELECT id FROM attempts WHERE session = ? AND task = ? AND attempt = ? AND agent = ?",
      line.session,
      line.task,
      line.attempt,
      line.agent,
    )[0]
    connection.run(
      `INSERT OR REPLACE INTO decisions (id, session, attempt, point, question_set, input_hash, chosen, weight,
         answered_by, source, took_ms, cost_usd, outcome, outcome_why, options)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      line.id,
      line.session,
      (attempt?.id as string | undefined) ?? null,
      line.point,
      line.questionSet,
      line.inputHash,
      line.chosen,
      line.options.find((option) => option.value === line.chosen)?.weight ?? null,
      line.answeredBy,
      line.source,
      Math.round(line.took ?? line.attempts.reduce((sum, asked) => sum + asked.ms, 0)),
      // What asking cost is on the model lines of the call, not on this line.
      0,
      line.outcome.verdict,
      line.outcome.why ?? null,
      JSON.stringify(line.options),
    )
  }

  function saveAttempt(connection: Connection, attempt: Attempt) {
    if (connection.all("SELECT 1 FROM sessions WHERE id = ?", attempt.session).length === 0) return
    connection.run(
      `INSERT OR REPLACE INTO attempts (id, session, task, attempt, agent, parent, task_kind, risk, model, effort,
         picked_by, tokens_in, tokens_cached, tokens_out, cost_usd, list_usd, started_at, ended_at, verdict, failure,
         features) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      attempt.id,
      attempt.session,
      attempt.task,
      attempt.attempt,
      attempt.agent,
      attempt.parent ?? null,
      attempt.taskKind,
      attempt.risk,
      attempt.model,
      attempt.effort ?? null,
      attempt.pickedBy,
      attempt.tokensIn ?? null,
      attempt.tokensCached ?? null,
      attempt.tokensOut ?? null,
      attempt.costUsd ?? null,
      attempt.listUsd ?? null,
      Math.round(attempt.startedAt),
      attempt.endedAt === undefined ? null : Math.round(attempt.endedAt),
      attempt.verdict ?? null,
      attempt.failure ?? null,
      JSON.stringify(attempt.features),
    )
  }

  /** An index made before sessions had a parent and an agent gets the columns; its rows stay without them. */
  function widen(connection: Connection) {
    const known = new Set(connection.all("SELECT name FROM pragma_table_info('sessions')").map((row) => row.name))
    for (const column of ["parent", "agent"])
      if (!known.has(column)) connection.exec(`ALTER TABLE sessions ADD COLUMN ${column} TEXT`)
  }

  /** Adds the sessions whose files the index does not know, all of them when it is new. */
  function catchUp(connection: Connection) {
    const listed = new Map(connection.all("SELECT id, file FROM sessions").map((row) => [row.id, row.file as string]))
    const known = new Set(listed.values())
    const added = new Set<string>()
    const decisions: LeanLines.Of<"decision">[] = []
    for (const name of names()) {
      if (known.has(name) || strays.has(name)) continue
      try {
        const lines = [...fold(texts(folder.file(name))).values()]
        if (lines.length === 0) continue
        const id = lines[0].session
        const other = listed.get(id)
        decisions.push(...lines.filter((line) => line.kind === "decision"))
        if (other !== undefined && folder.has(other)) {
          strays.add(name)
          continue
        }
        saveSession(connection, summary(id, name, lines))
        listed.set(id, name)
        added.add(id)
      } catch (cause) {
        options.warn("a session file cannot be read", cause)
      }
    }
    for (const row of added.size > 0 ? texts(folder.file(HISTORY)) : []) {
      const attempt = attemptText(row)
      if (attempt && added.has(attempt.session)) saveAttempt(connection, attempt)
    }
    for (const line of decisions) if (listed.has(line.session)) saveDecision(connection, line)
  }

  /** Which file the index is now; another process may have made it anew. */
  function current() {
    const info = LeanFolder.look(folder.file(INDEX))
    return info && `${info.dev}:${info.ino}`
  }

  function connect(): Connection {
    if (database && database.file !== undefined && database.file === current()) return database.connection
    database?.connection.close()
    database = undefined
    folder.prepare("sessions")
    const attempt = () => {
      const connection = LeanSqlite.open(folder.database(INDEX))
      try {
        connection.transaction(() => {
          if (connection.all("SELECT 1 FROM sqlite_master WHERE name = 'sessions'").length === 0)
            connection.exec(LeanSql.INDEX)
          widen(connection)
          catchUp(connection)
        })
        return { connection, file: current() }
      } catch (cause) {
        connection.close()
        throw cause
      }
    }
    try {
      database = attempt()
    } catch (cause) {
      // Another process is writing to it, so it is not broken.
      if (/locked|busy/i.test(String(cause))) throw cause
      options.warn("the index of the log is rebuilt", cause)
      rmSync(folder.file(INDEX), { force: true })
      database = attempt()
    }
    return database.connection
  }

  /** The file of a session that this store has not read or that has another name now. */
  function locate(id: string) {
    if (!folder.has("sessions")) return
    const listed = (connection: Connection) => {
      const file = connection.all("SELECT file FROM sessions WHERE id = ?", id)[0]?.file as string | undefined
      return file !== undefined && folder.has(file) ? file : undefined
    }
    try {
      const connection = connect()
      return (
        listed(connection) ??
        connection.transaction(() => {
          catchUp(connection)
          return listed(connection)
        })
      )
    } catch (cause) {
      options.warn("the index of the log cannot be read", cause)
      return names().find((name) => fold(texts(folder.file(name))).values().next().value?.session === id)
    }
  }

  /** Reads the file of a session again when another process wrote to it, renamed it or removed it. */
  function refresh(value: Session) {
    try {
      const before = value.file === undefined ? undefined : stampOf(value.file)
      if (before && before.size === value.stamp?.size && before.time === value.stamp.time) return
      const file = before ? value.file : locate(value.id)
      // Taken before the lines, so that one added meanwhile is read the next time.
      const stamp = file === undefined ? undefined : stampOf(file)
      if (file === undefined || !stamp) {
        // Lines that could not be written stay; those of a file that was removed go, and only the numbers go on.
        if (value.stamp) value.lines = new Map()
        value.stamp = undefined
        value.file = undefined
        return
      }
      const lines = fold(texts(folder.file(file)))
      const read = counted(lines)
      value.lines = lines
      value.file = file
      value.stamp = stamp
      value.seq = Math.max(value.seq, read.seq)
      // A message that has no line yet has already begun its task here.
      if (read.task > value.task) Object.assign(value, { task: read.task, attempt: read.attempt })
      else if (read.task === value.task) value.attempt = Math.max(value.attempt, read.attempt)
      value.worked ||= read.worked
    } catch (cause) {
      options.warn("a session file cannot be read", cause)
    }
  }

  function session(id: string): Session {
    const value = sessions.get(id) ?? { id, seq: 0, lines: new Map<string, Line>(), task: 1, attempt: 1, worked: false }
    sessions.set(id, value)
    refresh(value)
    return value
  }

  function place(current: Session, line: Line) {
    const titled = line.kind === "system" && line.event === "start"
    if (current.file && !titled) return current.file
    const start = titled ? line : undefined
    const stem = `sessions/${day(start?.at ?? line.at)}-${slug(start?.name ?? "session")}`
    let name = `${stem}.jsonl`
    for (let next = 2; name !== current.file && folder.has(name); next++)
      name = `${stem}-${next}.jsonl`
    if (current.file && current.file !== name && folder.has(current.file))
      renameSync(folder.file(current.file), folder.file(name))
    current.file = name
    return name
  }

  return {
    /** Writes one line; the line is missing when it is not one that a reader would accept. */
    write(entry: LeanLines.Entry): { readonly id: string; readonly line?: Line } {
      const current = session(entry.session)
      const id = entry.id ?? randomUUID()
      const before = current.lines.get(id)
      const at = entry.at ?? before?.at ?? Date.now()
      const took =
        entry.took ?? (before?.status === "running" && entry.status !== "running" ? Date.now() - at : undefined)
      const text = JSON.stringify(
        clean({
          ...entry,
          v: LeanLines.VERSION,
          id,
          seq: current.seq + 1,
          task: entry.task ?? before?.task ?? current.task,
          attempt: entry.attempt ?? before?.attempt ?? current.attempt,
          at,
          took,
        }),
      )
      const line = Option.getOrUndefined(LeanLines.decode(text))
      if (!line) {
        options.warn("a line of the log was refused", { kind: entry.kind, name: entry.name })
        return { id }
      }
      current.seq = line.seq
      current.lines.set(id, line)
      try {
        folder.prepare("sessions")
        const file = place(current, line)
        const size = (current.stamp?.size ?? 0) + append(file, text)
        current.stamp = stampOf(file)
        // Another process wrote in between.
        if (current.stamp?.size !== size) {
          current.stamp = undefined
          refresh(current)
        }
        const connection = connect()
        saveSession(connection, summary(current.id, current.file!, [...current.lines.values()]))
        if (line.kind === "decision") saveDecision(connection, line)
      } catch (cause) {
        options.warn("the log cannot be written", cause)
      }
      return { id, line }
    },
    attempt(value: Attempt) {
      const current = session(value.session)
      if (value.task === current.task) current.attempt = value.attempt
      try {
        folder.prepare("sessions")
        const attempt = clean(value)
        append(HISTORY, JSON.stringify(attempt))
        const connection = connect()
        if (current.file) saveSession(connection, summary(current.id, current.file, [...current.lines.values()]))
        saveAttempt(connection, attempt)
      } catch (cause) {
        options.warn("an attempt cannot be written", cause)
      }
    },
    lines(id: string, after = 0): readonly Line[] {
      return [...session(id).lines.values()].filter((line) => line.seq > after)
    },
    sessions(): readonly SessionSummary[] {
      try {
        if (!folder.has("sessions")) return []
        return connect()
          .all("SELECT * FROM sessions ORDER BY started_at, id")
          .map((row) => ({
            id: row.id as string,
            ...(row.parent === null ? {} : { parent: row.parent as string }),
            ...(row.agent === null ? {} : { agent: row.agent as string }),
            file: row.file as string,
            title: row.title as string,
            startedAt: row.started_at as number,
            ...(row.duration_ms === null ? {} : { durationMs: row.duration_ms as number }),
            ...(row.branch === null ? {} : { branch: row.branch as string }),
            ...(row.git_commit === null ? {} : { commit: row.git_commit as string }),
            configHash: row.config_hash as string,
            harness: row.harness as string,
            costUsd: row.cost_usd as number,
            listUsd: row.list_usd as number,
            tokens: row.tokens as number,
            agents: row.agents as number,
            failures: row.failures as number,
            timeouts: row.timeouts as number,
            ...(row.receipt === null ? {} : { receipt: row.receipt as SessionSummary["receipt"] }),
          }))
      } catch (cause) {
        options.warn("the index of the log cannot be read", cause)
        return []
      }
    },
    attempts(filter?: { readonly session?: string }): readonly Attempt[] {
      try {
        if (!folder.has("sessions")) return []
        return connect()
          .all(
            "SELECT * FROM attempts WHERE ? IS NULL OR session = ? ORDER BY started_at, id",
            filter?.session ?? null,
            filter?.session ?? null,
          )
          .map((row) => {
            const optional = <Value>(key: string, value: unknown) =>
              value === null ? {} : ({ [key]: value } as Record<string, Value>)
            return {
              id: row.id as string,
              session: row.session as string,
              task: row.task as number,
              attempt: row.attempt as number,
              agent: row.agent as string,
              ...optional("parent", row.parent),
              taskKind: row.task_kind as Attempt["taskKind"],
              risk: row.risk as Attempt["risk"],
              model: row.model as string,
              ...optional("effort", row.effort),
              pickedBy: row.picked_by as Attempt["pickedBy"],
              ...optional("tokensIn", row.tokens_in),
              ...optional("tokensCached", row.tokens_cached),
              ...optional("tokensOut", row.tokens_out),
              ...optional("costUsd", row.cost_usd),
              ...optional("listUsd", row.list_usd),
              startedAt: row.started_at as number,
              ...optional("endedAt", row.ended_at),
              ...optional("verdict", row.verdict),
              ...optional("failure", row.failure),
              features: JSON.parse(row.features as string) as string[],
            } as Attempt
          })
      } catch (cause) {
        options.warn("the index of the log cannot be read", cause)
        return []
      }
    },
    current(id: string) {
      const current = session(id)
      return { task: current.task, attempt: current.attempt }
    },
    /** A message of the user is being worked on: the first one is task 1, each later one the next. */
    message(id: string) {
      const current = session(id)
      if (current.worked) {
        current.task++
        current.attempt = 1
      }
      current.worked = true
    },
    /** Removes session files that were last written more than `days` ago. */
    expire(days: number) {
      try {
        const oldest = Date.now() - days * 86_400_000
        const isOld = (name: string) => (stampOf(name)?.time ?? oldest) < oldest
        const old = names().filter(isOld)
        if (old.length === 0) return
        // The index itself stays: other stores have it open.
        const connection = connect()
        connection.transaction(() => {
          for (const name of old) {
            const of = "session IN (SELECT id FROM sessions WHERE file = ?)"
            connection.run(`DELETE FROM decisions WHERE ${of}`, name)
            connection.run(`DELETE FROM attempts WHERE ${of}`, name)
            connection.run("DELETE FROM sessions WHERE file = ?", name)
          }
        })
        // One that somebody wrote to meanwhile is found again by its file.
        for (const name of old) if (isOld(name)) rmSync(folder.file(name), { force: true })
        strays.clear()
      } catch (cause) {
        options.warn("old session files cannot be removed", cause)
      }
    },
    close() {
      database?.connection.close()
      database = undefined
    },
  }
}

export type Store = ReturnType<typeof make>
