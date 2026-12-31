export * as LeanPageData from "./data.js"

import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import { Path } from "@vaxon/util/global"
import { Effect, Fiber, Option, Stream } from "effect"
import type { Lean, Register } from "../src/lean.js"
import { LeanLines, type Line } from "../src/lines.js"
import { LeanLogRecord } from "../src/log/record.js"
import { LeanPages, type Answer, type Request } from "../src/pages.js"
import { LeanRpc } from "../src/rpc.js"
import type { SessionSummary } from "../src/services.js"
import { DEFAULTS, gaps as notes } from "../src/settings.js"
import type { Allowance, Gap, Message, Overview, Project } from "./messages.js"

interface Open {
  /** Asks the subscription at most once a minute, because the overview is read again with every new line. */
  readonly allowances: Effect.Effect<readonly Allowance[]>
  /** The same, or nothing when the answer takes long; it is still kept for the next time. */
  readonly soon: Effect.Effect<readonly Allowance[]>
  /** What was found in the file of a session, until that file changes. */
  readonly files: Map<string, { readonly state: string; readonly gaps: readonly Gap[] }>
}

const open = new WeakMap<Lean, Open>()

export const register: Register = Effect.fnUntraced(function* (lean) {
  const scope = yield* Effect.scope
  const allowances = yield* Effect.cachedWithTTL(
    Effect.suspend(() => lean.host.allowances()),
    "1 minute",
  )
  const soon = Effect.forkIn(allowances, scope).pipe(
    Effect.flatMap(Fiber.join),
    Effect.timeoutOption("2 seconds"),
    Effect.map(Option.getOrElse((): readonly Allowance[] => [])),
  )
  open.set(lean, { allowances, soon, files: new Map() })
})

const json = (value: unknown): Answer => ({ type: "application/json", body: JSON.stringify(value) })
const refuse = (status: number): Answer => ({ status, type: "text/plain; charset=utf-8", body: "" })
const project = (directory: string): Project => ({ directory, name: path.basename(directory) || directory })

// Signing in opens the folder of the user's settings too, which is no project of theirs.
const isProject = (directory: string) =>
  path.resolve(directory) !== path.resolve(process.env.VAXON_CONFIG_DIR ?? Path.config)

/** Stretches of numbers that no line of the file has; every line that was written took the next one, from 1. */
function missing(session: string, text: string): readonly Gap[] {
  const seqs = text.split("\n").flatMap((row) => Option.toArray(LeanLines.decode(row)).map((line) => line.seq))
  return seqs
    .toSorted((left, right) => left - right)
    .flatMap((seq, index, all) => {
      const before = all[index - 1] ?? 0
      return seq > before + 1 ? [{ session, from: before + 1, to: seq - 1 }] : []
    })
}

/** Read from the file: the log hands over the last state of each action, and between those the numbers always jump. */
const gaps = (lean: Lean, session: SessionSummary): Effect.Effect<readonly Gap[]> =>
  Effect.tryPromise(async () => {
    const known = open.get(lean)?.files
    const file = path.join(lean.folders.lean, session.file)
    const { mtimeMs, size } = await stat(file)
    const state = `${file} ${mtimeMs} ${size}`
    const before = known?.get(session.id)
    if (before?.state === state) return before.gaps
    const found = missing(session.id, await readFile(file, "utf8"))
    known?.set(session.id, { state, gaps: found })
    return found
  }).pipe(
    // The file gets another name with a new title and goes when it is old; the next reading finds it.
    Effect.catch((error) =>
      (error.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
        ? Effect.succeed([])
        : Effect.logWarning("the page could not read a session file", { error }).pipe(Effect.as([])),
    ),
  )

type Route = (lean: Lean, request: Request) => Effect.Effect<Answer>

const overview: Route = Effect.fnUntraced(function* (lean) {
  const { log, limits, memory } = lean.services
  const settings = lean.settings()
  const sessions = yield* log.sessions()
  // Refused values are known to the settings service only; without its answer the page still shows the rest.
  const problems = yield* lean.ctx
    .rpc(LeanRpc.Definition)
    .settings({})
    .pipe(
      Effect.map((answer) => answer.problems),
      Effect.catchCause((cause) =>
        Effect.logWarning("the page could not read the refused settings", { cause }).pipe(
          Effect.as(["The refused settings could not be read, see the log of the tool"]),
        ),
      ),
    )
  return json({
    project: project(lean.folders.project),
    settings: lean.shown(),
    problems,
    notes: notes(settings),
    allowances: yield* open.get(lean)?.soon ?? Effect.succeed([]),
    gaps: (yield* Effect.forEach(sessions, (session) => gaps(lean, session), { concurrency: 8 })).flat(),
    sessions,
    attempts: yield* log.attempts(),
    spentUsd: settings.limits.enabled
      ? yield* limits.project()
      : sessions.reduce((sum, session) => sum + session.costUsd, 0),
    memory: { ...(yield* memory.state()), list: yield* memory.list({ ended: true }) },
  } satisfies Overview)
})

/** Every open folder of the project; they share one page. */
const folders = (lean: Lean): readonly Lean[] => LeanPages.projects().get(lean.folders.project) ?? []
const last = (lines: readonly Line[]) => lines.reduce((most, line) => Math.max(most, line.seq), 0)

const lines: Route = Effect.fnUntraced(function* (lean, request) {
  const session = request.query.get("session")
  if (!session) return refuse(400)
  // Only the folder a session runs in follows it; what the others know of it can be older.
  const known = yield* Effect.forEach(folders(lean), (folder) => folder.services.log.lines(session))
  const newest = known.reduce<readonly Line[]>((best, found) => (last(found) > last(best) ? found : best), [])
  const ended = new Map(LeanLogRecord.abandoned(newest).map((line) => [line.id, line]))
  return json({ lines: newest.map((line) => ended.get(line.id) ?? line) })
})

const allowance: Route = (lean) =>
  (open.get(lean)?.allowances ?? lean.host.allowances()).pipe(
    Effect.map((windows) => json(windows satisfies readonly Allowance[])),
  )

const encoder = new TextEncoder()

const live: Route = (lean) =>
  Effect.sync(() => {
    // Folders open and close and their logs are switched on and off while the page is open.
    const news = Stream.tick("500 millis").pipe(
      Stream.map(() => folders(lean).map((folder) => ({ folder, log: folder.services.log }))),
      Stream.changesWith(
        (left, right) =>
          left.length === right.length &&
          left.every((item, index) => item.folder === right[index]?.folder && item.log === right[index].log),
      ),
      Stream.switchMap((all) =>
        Stream.mergeAll(
          [
            Stream.succeed<Message>({ type: "ready" }),
            ...all.map(({ log }) => log.live.pipe(Stream.map((line): Message => ({ type: "line", line })))),
            ...all.map(({ folder }) => folder.changes.pipe(Stream.map((): Message => ({ type: "settings" })))),
          ],
          { concurrency: "unbounded" },
        ),
      ),
    )
    const closed = Effect.gen(function* () {
      while (folders(lean).length) yield* Effect.sleep("500 millis")
    })
    // An empty line now and then tells both sides that the other one is still there.
    const alive = Stream.tick("10 seconds").pipe(Stream.map(() => ""))
    return {
      type: "application/x-ndjson",
      body: news.pipe(
        Stream.map((message) => JSON.stringify(message)),
        Stream.merge(alive),
        Stream.map((text) => encoder.encode(`${text}\n`)),
        Stream.interruptWhen(closed),
      ),
    }
  })

/** Whether a path names a setting of the page's look; the switch of the page itself is not one. */
function isLook(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || !value.every((part) => typeof part === "string")) return false
  const [first, second] = value
  const { enabled: _, live, ...look } = DEFAULTS.observability
  if (value.length === 1) return Object.hasOwn(look, first)
  return value.length === 2 && first === "live" && Object.hasOwn(live, second)
}

function parse(text: string): Readonly<Record<string, unknown>> {
  try {
    return Object(JSON.parse(text))
  } catch {
    return {}
  }
}

const look: Route = Effect.fnUntraced(function* (lean, request) {
  const body = parse(request.body)
  if (!isLook(body.path) || body.value === undefined) return refuse(400)
  return json({ problems: yield* lean.writeSetting("user", ["observability", ...body.path], body.value) })
})

const READ: ReadonlyMap<string, Route> = new Map([
  ["overview", overview],
  ["lines", lines],
  ["allowance", allowance],
  ["live", live],
])

// [SOT:api:observability] what the page reads and writes below /api/observability/; the web server has checked who asks
export const answer = (request: Request): Effect.Effect<Answer | undefined> => {
  const route = request.path === "look" ? look : READ.get(request.path)
  if (!route && request.path !== "projects") return Effect.succeed(undefined)
  if (request.method !== (route === look ? "POST" : "GET")) return Effect.succeed(refuse(405))
  const projects = new Map([...LeanPages.projects()].filter(([directory]) => isProject(directory)))
  if (!route) return Effect.succeed(json([...projects.keys()].map(project)))
  const named = request.query.get("project")
  // What the folders share is read through the one that has been open longest.
  const lean = (named === null ? projects.values().next().value : projects.get(named))?.[0]
  return lean ? route(lean, request) : Effect.succeed(undefined)
}
