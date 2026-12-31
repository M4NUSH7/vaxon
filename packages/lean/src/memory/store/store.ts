export * as LeanMemory from "./store.js"

import { createHash, randomUUID } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { CrossSpawnSpawner } from "@vaxon/util/cross-spawn-spawner"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { Clock, Context, Effect, Layer, Scope, Semaphore } from "effect"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { LeanFolder } from "../../folder.js"
import type { Lean } from "../../lean.js"
import type { Ask, Category, Fact, Memory, Proposal, Trust } from "../../services.js"
import { LeanSql } from "../../sql.js"
import { LeanSqlite, type Connection } from "../../sqlite.js"
import { LeanMemoryChain, type Row } from "./chain.js"
import { LeanMemoryCheck } from "./check.js"
import { LeanMemoryMark } from "./mark.js"
import { LeanMemoryWeigh } from "./weigh.js"
import { LeanMemoryWords } from "./words.js"

const FILE = "memory.db"
const VERSION = 2

/** Creates or upgrades the tables once, also when two programs open the file at the same time. */
function open(file: string, owner = ""): Connection {
  const db = LeanSqlite.open(file)
  try {
    db.transaction(() => {
      const version = Number(db.all("PRAGMA user_version")[0]?.user_version)
      if (version > VERSION) throw new Error(`${FILE} was written by a newer version of this tool`)
      if (version < 1) db.exec(LeanSql.MEMORY)
      db.exec(LeanSql.CHAIN_STATE)
      if (!db.all("SELECT 1 FROM pragma_table_info('chain_state') WHERE name = 'owner'").length)
        db.exec(LeanSql.CHAIN_STATE_OWNER)
      if (version !== VERSION) {
        db.exec(LeanSql.CHAIN_STATE_FILL)
        db.exec(`PRAGMA user_version = ${VERSION}`)
      }
      // A state that was lost comes back only to name the owner: its checksum never fits.
      if (owner)
        db.run(
          `INSERT INTO chain_state (one, facts, last_hash, owner) VALUES (1, 0, 'lost', ?)
             ON CONFLICT (one) DO UPDATE SET owner = excluded.owner WHERE owner = ''`,
          owner,
        )
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

// [SOT:policy:memory-owner] a file is this folder's own when it names its id, or names nobody in a folder just adopted
function mine({ file, owner, adopted, aside }: LeanFolder.Owned) {
  // Asked first: opening the file would already apply what lies beside it.
  if (brought(file, owner)) aside()
  const named = ownerOf(file)
  if (named !== undefined && named !== owner && !(named === "" && adopted)) aside()
  return open(file, owner)
}

/** Whether a journal or log beside the file, read as a copy, is of another owner; one that cannot be read stays. */
function brought(file: string, owner: string) {
  return ["-journal", "-wal"].some((side) => {
    if (!LeanFolder.look(file + side)) return false
    const folder = mkdtempSync(path.join(tmpdir(), "lean-memory-"))
    try {
      const copy = path.join(folder, FILE)
      copyFileSync(file, copy)
      copyFileSync(file + side, copy + side)
      const named = ownerOf(copy)
      return !!named && named !== owner
    } catch {
      return false
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
}

/** The owner a file names, "" when it names none; nothing for a file that is still empty. */
function ownerOf(file: string): string | undefined {
  const read = (readonly: boolean) => {
    const db = LeanSqlite.open(file, { readonly })
    try {
      const tables = db.all("SELECT name FROM sqlite_master")
      if (!tables.length && !Number(db.all("PRAGMA user_version")[0]?.user_version)) return undefined
      if (!tables.some((table) => table.name === "chain_state")) return ""
      const owner = db.all("SELECT * FROM chain_state LIMIT 1")[0]?.owner
      return typeof owner === "string" ? owner : ""
    } finally {
      db.close()
    }
  }
  try {
    // Reading alone leaves the files beside it as they are.
    return read(true)
  } catch {
    try {
      // What a crash left unfinished is only put right by a connection that may write.
      return read(false)
    } catch (error) {
      if (error instanceof Error && error.message.includes("file is not a database")) return ""
      throw error
    }
  }
}

/** The memory of all projects lies in the tool's own folder. */
function shared(folder: string) {
  mkdirSync(folder, { recursive: true })
  const file = path.join(folder, FILE)
  LeanFolder.secure(file)
  return file
}

const list = (value: unknown) => JSON.parse(String(value)) as readonly string[]

const toFact = (row: Row): Fact => ({
  id: String(row.id),
  category: row.category as Category,
  text: String(row.text),
  why: String(row.why),
  scope: row.scope as Fact["scope"],
  trust: row.trust as Trust,
  session: String(row.session),
  events: list(row.events),
  quote: String(row.quote),
  files: list(row.files),
  tags: list(row.tags),
  ...(row.git_commit === null ? {} : { commit: String(row.git_commit) }),
  validFrom: Number(row.valid_from),
  ...(row.replaces === null ? {} : { replaces: String(row.replaces) }),
  decisionId: String(row.decision_id),
  createdAt: Number(row.created_at),
})

/** A row that another program changed is not handed out. */
const facts = (rows: readonly Row[]) => rows.filter(LeanMemoryChain.unchanged).map(toFact)

// The view has no rowid, and the index still holds ended facts: the limit counts only what is in force.
function search(db: Connection, text: string, limit: number) {
  const query = LeanMemoryWords.query(text)
  if (query === undefined || limit < 1) return []
  return facts(
    db.all(
      `SELECT f.* FROM facts_search JOIN facts f ON f.rowid = facts_search.rowid JOIN current_facts c ON c.id = f.id
         WHERE facts_search MATCH ? ORDER BY facts_search.rank, f.rowid DESC LIMIT ?`,
      query,
      limit,
    ),
  )
}

/** The best of each file in turn, because their ranks cannot be compared. */
const merge = (found: readonly (readonly Fact[])[], limit: number) =>
  Array.from({ length: Math.max(0, ...found.map((facts) => facts.length)) }, (_, index) =>
    found.flatMap((facts) => facts.slice(index, index + 1)),
  )
    .flat()
    .slice(0, limit)

/** `beside`: a fact with the same words that stays. */
type Settled = { readonly decisionId: string; readonly replaces?: string; readonly beside?: string }

// [SOT:policy:memory-same-time] the user's word and a passed check of the same time stand side by side
const together = (proposal: Proposal, old: Fact) =>
  proposal.trust === "user" && old.trust === "check" && proposal.validFrom === old.validFrom

/** Adds a checked fact at the end of the chain. False when the facts changed while the decision was made. */
function add(db: Connection, id: string, proposal: Proposal, settled: Settled, now: number) {
  return db.transaction(() => {
    const current = db.all("SELECT id, text, valid_from FROM current_facts")
    const old = current.find((row) => row.id === settled.replaces)
    if (settled.replaces !== undefined && !old) return false
    const others = current.filter((row) => row !== old && row.id !== settled.beside)
    if (others.some((row) => LeanMemoryWords.same(String(row.text), proposal.text))) return false
    const before = db.all("SELECT hash FROM facts ORDER BY rowid DESC LIMIT 1")[0]?.hash ?? ""
    const row = {
      id,
      category: proposal.category,
      text: proposal.text,
      why: proposal.why,
      scope: proposal.scope,
      trust: proposal.trust,
      session: proposal.session,
      events: JSON.stringify(proposal.events),
      quote: proposal.quote,
      files: JSON.stringify(proposal.files),
      tags: JSON.stringify(proposal.tags),
      git_commit: proposal.commit ?? null,
      valid_from: proposal.validFrom,
      replaces: settled.replaces ?? null,
      decision_id: settled.decisionId,
      created_at: now,
      prev_hash: before,
    }
    const hash = LeanMemoryChain.hash(row, before)
    const names = [...Object.keys(row), "hash"]
    db.run(
      `INSERT INTO facts (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
      ...Object.values(row),
      hash,
    )
    // A state that does not fit the facts stays as it is: catching up would hide what was deleted.
    db.run("UPDATE chain_state SET facts = facts + 1, last_hash = ? WHERE last_hash = ?", hash, before)
    if (old)
      db.run(
        "INSERT INTO fact_ends (fact_id, valid_to, replaced_by, reason) VALUES (?, ?, ?, 'replaced')",
        old.id,
        Math.max(proposal.validFrom, Number(old.valid_from)),
        id,
      )
    return true
  })
}

// [SOT:service:memory-store] the only way in is `propose`, which checks the proposal against the log first
export const make = Effect.fn("LeanMemory.make")(function* (
  lean: Pick<Lean, "folders" | "settings" | "services" | "environment">,
): Effect.fn.Return<Memory, never, Scope.Scope> {
  const opened = (connect: () => Connection) =>
    Effect.acquireRelease(Effect.sync(connect), (db) => Effect.sync(() => db.close()))
  const folder = yield* LeanFolder.open(lean)
  const own = yield* opened(() => folder.owned(FILE, mine))
  const scope = yield* Effect.scope
  const spawner = Context.get(yield* Layer.build(LayerNode.compile(CrossSpawnSpawner.node)), ChildProcessSpawner)
  const mark = LeanMemoryMark.make(lean, spawner)
  const lock = Semaphore.makeUnsafe(1)
  const opening = Semaphore.makeUnsafe(1)
  const state = { shared: undefined as Connection | undefined }
  /** Sessions whose last lines have to be read again, because nobody could decide about a proposal. */
  const waiting = new Set<string>()
  /** What was read in the task a session is at, to judge the decision when a fact turns out to be old. */
  const reads = new Map<string, { task: number; answers: { decision: string; facts: readonly string[] }[] }>()

  /** This project's facts, and with the wider reach those of all projects. */
  const files = Effect.suspend(() => {
    if (lean.settings().memory.reach !== "global") return Effect.succeed([own])
    return opening.withPermit(
      Effect.gen(function* () {
        state.shared ??= yield* opened(() => open(shared(lean.folders.data))).pipe(Scope.provide(scope))
        return [own, state.shared]
      }),
    )
  })

  const related: Memory["related"] = Effect.fn("LeanMemory.related")(function* (text, limit) {
    const most = Math.trunc(limit)
    return merge(
      (yield* files).map((db) => search(db, text, most)),
      Math.max(0, most),
    )
  })

  const line = (session: string) => ({
    session,
    agent: lean.settings().memory.agent,
    kind: "memory" as const,
    name: "memory",
  })

  const find: Memory["find"] = Effect.fn("LeanMemory.find")(function* (query) {
    const { candidates, return_max, applies_min, conflict_within } = lean.settings().memory
    const log = lean.services.log
    const entry = { ...line(query.session), agent: query.agent, op: "find" as const }
    const started = yield* Clock.currentTimeMillis
    const id = yield* log.write({ ...entry, status: "running", facts: [] })
    if (query.ids) {
      const all = yield* files
      const named = [...new Set(query.ids)].flatMap((id) =>
        all.flatMap((db) => facts(db.all("SELECT * FROM current_facts WHERE id = ?", id))),
      )
      // Each one alone: nobody was asked whether they contradict each other.
      const marked = yield* Effect.forEach(named, (fact) => mark({ facts: [fact], conflicting: [] }, false), {
        concurrency: "unbounded",
      })
      const took = (yield* Clock.currentTimeMillis) - started
      yield* log.write({ ...entry, id, status: "ok", took, facts: named.map((fact) => fact.id) })
      return { facts: marked.flat(), conflicting: [] }
    }
    const found = return_max > 0 ? yield* related(query.text, candidates) : []
    const choose = (weights: ReadonlyMap<string, number>) =>
      LeanMemoryWeigh.read(found, weights, return_max, applies_min, conflict_within)
    const { rule, ...ask } = LeanMemoryWeigh.readAsk(query.text, found, return_max)
    const decided = found.length
      ? yield* lean.services.decisions.ask({
          ...ask,
          rule: {
            name: `${rule.name}; likely from ${applies_min}, close within ${conflict_within}`,
            choose: (weights) =>
              choose(weights)
                .facts.map((fact) => fact.id)
                .join(",") || "none",
          },
          point: "memory_read",
          session: query.session,
          agent: query.agent,
          parentId: id,
        })
      : undefined
    // Without an answer the best matches are still better than the claim that there is no record.
    const result = decided ? choose(decided.weights) : { facts: found.slice(0, return_max), conflicting: [] }
    const ids = result.facts.map((fact) => fact.id)
    if (decided) {
      const { task } = yield* log.current(query.session)
      const known = reads.get(query.session)
      const answers = known?.task === task ? known.answers : []
      reads.set(query.session, { task, answers: [...answers, { decision: decided.id, facts: ids }] })
    }
    const marked = yield* mark(result, decided !== undefined)
    yield* log.write({
      ...entry,
      id,
      status: "ok",
      took: (yield* Clock.currentTimeMillis) - started,
      facts: ids,
      ...(found.length && !decided ? { reason: "no decision model answered, best matches returned" } : {}),
    })
    return { facts: marked, conflicting: result.conflicting }
  })

  /** Which stored fact the proposal repeats or replaces; nothing when nobody could tell. */
  const decide = Effect.fnUntraced(function* (proposal: Proposal, db: Connection, parentId: string) {
    const all = yield* files
    const current = all.map((file) => facts(file.all("SELECT * FROM current_facts ORDER BY created_at DESC, id")))
    const mine = new Set(current[all.indexOf(db)]?.map((fact) => fact.id))
    const rule = (why: string, chosen: string) =>
      lean.services.log
        .write({
          session: proposal.session,
          agent: lean.settings().memory.agent,
          parentId,
          kind: "decision",
          name: "memory_write",
          status: "ok",
          point: "memory_write",
          question: LeanMemoryWeigh.writeAsk(proposal, []).question,
          questionSet: "memory_write/1",
          inputHash: createHash("sha256")
            .update(JSON.stringify([proposal, chosen]))
            .digest("hex"),
          options: [],
          attempts: [],
          answeredBy: "rule",
          source: "rule",
          rule: why,
          chosen,
          outcome: { verdict: "open" },
        })
        .pipe(Effect.map((decisionId) => ({ decisionId })))

    const twins = current.flat().filter((fact) => LeanMemoryWords.same(fact.text, proposal.text))
    const stronger = (fact: Fact) => LeanMemoryCheck.RANK[proposal.trust] > LeanMemoryCheck.RANK[fact.trust]
    if (twins.some((fact) => !stronger(fact))) return "repeat" as const
    const twin = twins.find((fact) => mine.has(fact.id))
    if (twin && together(proposal, twin))
      return { ...(yield* rule("the same words as a passed check of the same time", "new")), beside: twin.id }
    if (twin) {
      const settled = yield* rule("the same words from a stronger source", `replace:${twin.id}`)
      return { ...settled, replaces: twin.id }
    }

    // Words miss a fact that was worded in another way, so the newest of the same category are asked about too.
    const limit = lean.settings().memory.candidates
    const matching = yield* related([proposal.text, ...proposal.tags, ...proposal.files].join(" "), limit)
    const recent = merge(
      current.map((list) => list.filter((fact) => fact.category === proposal.category)),
      limit,
    ).filter((fact) => !matching.some((other) => other.id === fact.id))
    const compared = [...matching, ...recent].slice(0, limit)
    if (!compared.length) return yield* rule("nothing to compare with", "new")

    const ask: Ask = {
      ...LeanMemoryWeigh.writeAsk(proposal, compared),
      point: "memory_write",
      session: proposal.session,
      agent: lean.settings().memory.agent,
      parentId,
    }
    const decided = yield* lean.services.decisions.ask(ask)
    if (!decided) return undefined
    const answer = LeanMemoryWeigh.answer(decided.chosen)
    const old = answer && compared.find((fact) => fact.id === answer.id)
    if (!answer || !old) return { decisionId: decided.id }
    if (answer.kind === "repeat" && !stronger(old)) return "repeat" as const
    // Facts of all projects are not ended by one project: both stay, and reading them chooses.
    return mine.has(old.id) && !together(proposal, old) && LeanMemoryWeigh.mayReplace(proposal, old)
      ? { decisionId: decided.id, replaces: old.id }
      : { decisionId: decided.id }
  })

  /** Marks the decisions that this fact shows to be wrong. */
  const judge = Effect.fnUntraced(function* (db: Connection, proposal: Proposal, replaced: string, proof: string) {
    const wrong = (why: string) => ({ verdict: "wrong" as const, why, id: proof })
    const known = reads.get(proposal.session)
    const { task } = yield* lean.services.log.current(proposal.session)
    for (const answer of known?.task === task ? known.answers : [])
      if (answer.facts.includes(replaced))
        yield* lean.services.decisions.outcome(answer.decision, wrong("a returned fact was replaced in the same task"))
    if (proposal.trust !== "user") return
    const earlier = db.all(
      `SELECT o.text, n.decision_id FROM fact_ends e JOIN facts o ON o.id = e.fact_id JOIN facts n ON n.id = e.replaced_by
         WHERE n.id = ?`,
      replaced,
    )
    for (const row of earlier)
      if (LeanMemoryWords.same(String(row.text), proposal.text))
        yield* lean.services.decisions.outcome(
          String(row.decision_id),
          wrong("the user confirmed the fact that was replaced"),
        )
  })

  const record = (refusal: { session: string; reason: string; text: string }, now: number) =>
    own.run(
      "INSERT INTO rejected (id, text, reason, session, created_at) VALUES (?, ?, ?, ?, ?)",
      `rejected_${randomUUID()}`,
      LeanMemoryCheck.refusedText(refusal.text),
      refusal.reason,
      refusal.session,
      now,
    )

  const propose: Memory["propose"] = Effect.fn("LeanMemory.propose")(function* (given) {
    const started = yield* Clock.currentTimeMillis
    const log = lean.services.log
    const lines = yield* log.lines(given.session)
    const entry = line(given.session)
    const id = yield* log.write({ ...entry, op: "propose", status: "running", facts: [] })
    const end = (rest: {
      readonly op: "accept" | "reject" | "replace"
      readonly status: "ok" | "refused" | "failed"
      readonly facts: readonly string[]
      readonly reason?: string
    }) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => log.write({ ...entry, id, took: now - started, ...rest })),
        Effect.asVoid,
      )
    const all = yield* files
    const shared = given.scope === "global" ? all[1] : undefined
    const db = shared ?? own
    const proposal = {
      ...LeanMemoryCheck.tidy(given, started),
      scope: shared ? ("global" as const) : ("project" as const),
    }
    const reject = Effect.fnUntraced(function* (reason: Exclude<ReturnType<typeof LeanMemoryCheck.refuse>, undefined>) {
      record({ session: given.session, reason, text: given.text }, started)
      yield* end({ op: "reject", status: "refused", facts: [], reason })
      return { result: "rejected", reason } as const
    })

    const refused = LeanMemoryCheck.refuse(proposal, lines)
    if (refused) return yield* reject(refused)
    const settled = yield* decide(proposal, db, id)
    if (settled === "repeat") return yield* reject("repeat")
    const fact = `fact_${randomUUID()}`
    const now = yield* Clock.currentTimeMillis
    if (!settled || !add(db, fact, proposal, settled, now)) {
      // Nothing is stored or refused: the writer reads the same lines once more.
      waiting.add(given.session)
      yield* end({
        op: "reject",
        status: "failed",
        facts: [],
        reason: settled ? "the facts changed meanwhile" : "no decision model answered",
      })
      return { result: "rejected", reason: "no_decision" } as const
    }
    const replaces = "replaces" in settled ? settled.replaces : undefined
    yield* end({
      op: replaces ? "replace" : "accept",
      status: "ok",
      facts: replaces ? [fact, replaces] : [fact],
    })
    if (replaces) yield* judge(db, proposal, replaces, id)
    return { result: "stored", id: fact } as const
  }, lock.withPermit)

  return {
    find,
    propose,
    reject: (refusal) => Clock.currentTimeMillis.pipe(Effect.map((now) => void record(refusal, now))),
    related,
    position: (session) =>
      Effect.sync(() =>
        Number(own.all("SELECT last_seq FROM writer_position WHERE session = ?", session)[0]?.last_seq ?? 0),
      ),
    advance: (session, seq) =>
      Effect.sync(() => {
        if (waiting.delete(session)) return
        own.run(
          `INSERT INTO writer_position (session, last_seq) VALUES (?, ?)
             ON CONFLICT (session) DO UPDATE SET last_seq = max(last_seq, excluded.last_seq)`,
          session,
          Math.trunc(seq),
        )
      }),
    state: Effect.fn("LeanMemory.state")(function* () {
      const all = yield* files
      const sum = (sql: string) => all.reduce((total, db) => total + Number(db.all(sql)[0]?.n), 0)
      const lastWrite = Math.max(
        ...all.map((db) => Number(db.all("SELECT max(created_at) AS n FROM facts")[0]?.n ?? 0)),
      )
      return {
        facts: sum("SELECT count(*) AS n FROM current_facts"),
        rejected: sum("SELECT count(*) AS n FROM rejected"),
        ...(lastWrite ? { lastWrite } : {}),
        intact: all.every(LeanMemoryChain.intact),
      }
    }),
    /** Newest first. */
    list: Effect.fn("LeanMemory.list")(function* (options) {
      const rows = (yield* files).flatMap((db) =>
        db.all(
          `SELECT f.*, e.valid_to FROM facts f LEFT JOIN fact_ends e ON e.fact_id = f.id
             ${options?.ended ? "" : "WHERE e.fact_id IS NULL"} ORDER BY f.rowid DESC`,
        ),
      )
      return rows
        .map((row) => ({ ...toFact(row), ...(row.valid_to === null ? {} : { endedAt: Number(row.valid_to) }) }))
        .toSorted((left, right) => right.createdAt - left.createdAt)
    }),
  }
})
