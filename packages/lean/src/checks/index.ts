export * as LeanChecks from "./index.js"

import type { SessionIdle } from "@vaxon/plugin/effect/session"
import { Agent } from "@vaxon/schema/agent"
import { Session } from "@vaxon/schema/session"
import { CrossSpawnSpawner } from "@vaxon/util/cross-spawn-spawner"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { Cause, Context, Effect, Layer, Option, PubSub, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { parse } from "jsonc-parser"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { Register } from "../lean.js"
import { LeanOrigin } from "../origin.js"
import { LeanSecrets } from "../secrets.js"
import type { CheckResult, CheckRun } from "../services.js"
import { at, type Settings } from "../settings.js"
import { ChecksFiles } from "./files.js"
import { ChecksReceipt } from "./receipt.js"
import { LeanChecksRpc } from "./rpc.js"
import { ChecksRun } from "./run.js"
import { ChecksTests } from "./tests.js"

type Checks = Settings["checks"]
type Level = "quick" | "full"

/** One turn of a session, from its first model step on. */
interface Turn {
  /** The settings in force at the start; the checks of this turn are these. */
  readonly checks: Checks
  /** `lean.checks` as the settings files of the project held it at the start. */
  readonly written: string
  readonly files: ChecksFiles.Snapshot
  /** The files when the checks last looked. */
  checked: ChecksFiles.Snapshot
  task: number
  returns: number
  /** Nothing is left to check unless a file changes. */
  done: boolean
  /** Work of the session still runs in the background and will wake it. */
  waiting: boolean
  /** A new message arrived: the next execution is a new turn. */
  prompted: boolean
  /** This session or a subagent of it changed a file or ran a command. */
  worked: boolean
  /** The mark for a restart is stored. */
  marked: boolean
  /** Work of the session or its subagents ran in the background when the checks last looked. */
  background: boolean
}

/** Tools that leave files alone; what Code Mode (`execute`) changes by itself asks for the permission to edit. */
const READS = new Set([
  "read",
  "glob",
  "grep",
  "question",
  "todowrite",
  "websearch",
  "skill",
  "classify",
  "subagent",
  "execute",
])
/** Key of the mark that a turn with work leaves in the storage until its receipt. */
const MARK = "checks.turn."
/** Metadata of a permission request that only wants to know the rules. */
const PROBE = "vaxon.checks.probe"

const PROJECT_FILES = ["vaxon.json", "vaxon.jsonc", ".vaxon/vaxon.json", ".vaxon/vaxon.jsonc"]
const EXCERPT = 2_000
const RESTARTED = "the tool was restarted"

export const register: Register = Effect.fnUntraced(function* (lean) {
  const root = lean.folders.project
  const results = yield* PubSub.unbounded<CheckResult>()
  const latest = new Map<string, CheckResult>()
  const turns = new Map<string, Turn>()
  /** Sessions this process has looked at for what an earlier one left. */
  const seen = new Set<string>()
  /** Requests about the rules that no rule denied. */
  const allowed = new Set<string>()
  const spawner = Context.get(yield* Layer.build(LayerNode.compile(CrossSpawnSpawner.node)), ChildProcessSpawner)

  const rpc = yield* lean.ctx.rpc.register(LeanChecksRpc.Definition, {}).pipe(Effect.orDie)

  const environment = Effect.suspend(() => lean.environment("check", { ...process.env }))
  const scan = Effect.fnUntraced(function* (earlier?: ChecksFiles.Snapshot) {
    // Without a clean environment git does not start either, and the folder is read directly.
    const env = yield* environment.pipe(Effect.orElseSucceed(() => ({ PATH: "" })))
    return yield* Effect.promise(() => ChecksFiles.take(root, env, earlier))
  })
  const written = Effect.promise(async () =>
    JSON.stringify(
      await Promise.all(
        PROJECT_FILES.map(async (name) => {
          const text = await readFile(path.join(root, name), "utf8").catch(() => undefined)
          return text === undefined ? null : (at(parse(text), ["lean", "checks"]) ?? null)
        }),
      ),
    ),
  )
  const info = (session: string) => lean.ctx.session.get({ sessionID: Session.ID.make(session) })
  const common = Effect.fnUntraced(function* (session: string) {
    const found = yield* info(session).pipe(Effect.orElseSucceed(() => undefined))
    return { session, agent: found?.agent ?? "build" }
  })

  const publish = Effect.fnUntraced(function* (result: CheckResult) {
    latest.set(result.session, result)
    yield* PubSub.publish(results, result)
  })
  const line = Effect.fnUntraced(function* (result: CheckResult) {
    yield* lean.services.log.write({
      ...(yield* common(result.session)),
      kind: "system",
      event: "receipt",
      name: "receipt",
      task: result.task,
      detail: result.receipt.verdict,
      status: "ok",
      receipt: result.receipt,
    })
    yield* rpc.events
      .emit("receipt", { sessionID: result.session, line: ChecksReceipt.line(result.receipt) })
      .pipe(Effect.catchCause((cause) => Effect.logWarning("the receipt was not shown", { cause })))
  })

  /** Notes that a session, or a subagent of it, does more than read in the turn that is open. */
  const work = Effect.fnUntraced(function* (from: string) {
    let session = from
    while (!turns.has(session)) {
      const parent = (yield* info(session)).parentID
      if (!parent) return
      session = parent
    }
    const turn = turns.get(session)!
    turn.worked = true
    if (turn.marked) return
    turn.marked = true
    yield* lean.ctx.storage.set(MARK + session, { task: turn.task })
  })
  const unmark = (session: string) => lean.ctx.storage.remove(MARK + session)

  /** Whether the rules of the session's agent refuse a command; the engine decides it, and never asks for this. */
  const denied = Effect.fnUntraced(function* (session: string, command: string) {
    const id = crypto.randomUUID()
    const { agent } = yield* common(session)
    yield* lean.ctx.permission
      .assert({
        sessionID: Session.ID.make(session),
        agent: Agent.ID.make(agent),
        action: "shell",
        resources: [command],
        metadata: { [PROBE]: id },
      })
      .pipe(Effect.ignore)
    return !allowed.delete(id)
  })

  /** Why the commands that the agent may not run do not run now; nothing when the user allows them. */
  const refusal = Effect.fnUntraced(function* (session: string, commands: readonly string[], checks: Checks) {
    const form = lean.ctx.session.form
    const sessionID = Session.ID.make(session)
    const names = commands.map((command) => LeanSecrets.redact(command)).join("\n")
    const answer = yield* Effect.gen(function* () {
      const { id } = yield* form.create({
        sessionID,
        title: "Run the checks?",
        // A run without a person cancels a question and goes on.
        metadata: { kind: "question" },
        fields: [
          {
            key: "answer",
            type: "string",
            title: `The agent may not run these checks as shell commands, but it may have changed what they do:\n${names}`,
            required: true,
            options: [
              { value: "skip", label: "Do not run them" },
              { value: "run", label: "Run them now" },
            ],
          },
        ],
      })
      return yield* Effect.gen(function* () {
        while (true) {
          const { state } = yield* form.get({ sessionID, formID: id })
          if (state.status === "answered") return state.answer.answer
          if (state.status === "cancelled") return undefined
          yield* Effect.sleep("250 millis")
        }
      }).pipe(
        Effect.timeoutOption(checks.timeout_minutes * 60_000),
        Effect.map(Option.getOrUndefined),
        Effect.ensuring(form.cancel({ sessionID, formID: id }).pipe(Effect.ignore)),
      )
    }).pipe(Effect.orElseSucceed(() => undefined))
    if (answer === "run") return undefined
    return `the agent may not run it as a shell command, and ${answer === undefined ? "there was no answer" : "the user said no"}`
  })

  /** Runs one command and writes its two lines; with `refused` it only writes why it did not run. */
  const check = Effect.fnUntraced(function* (
    session: string,
    command: string,
    level: Level,
    checks: Checks,
    refused?: string,
  ) {
    const id = `chk_${crypto.randomUUID()}`
    const shown = LeanSecrets.redact(command)
    const entry = {
      ...(yield* common(session)),
      id,
      kind: "check" as const,
      name: shown,
      command: shown,
      level,
      at: Date.now(),
      afterLastChange: true,
    }
    yield* lean.services.log.write({ ...entry, status: "running" })
    const { ran, why } = yield* Effect.gen(function* () {
      if (refused !== undefined) return { why: refused }
      const env = yield* environment
      const limitMs = checks.timeout_minutes * 60_000
      return { ran: yield* ChecksRun.run(spawner, { command, cwd: root, env, limitMs }) }
    }).pipe(
      Effect.catch((error) => Effect.succeed({ ran: undefined, why: error.message })),
      Effect.onInterrupt(() =>
        lean.services.log.write({
          ...entry,
          took: Date.now() - entry.at,
          status: "failed",
          detail: "the check was interrupted",
        }),
      ),
    )
    const output = LeanSecrets.redact(ran?.output ?? why ?? "")
    const kept = lean.settings().log.output
    const done = {
      ...entry,
      took: ran?.tookMs ?? 0,
      status: !ran ? "refused" : ran.state === "passed" ? "ok" : ran.state,
      ...(ran?.exit === undefined ? {} : { exit: ran.exit }),
      ...(kept === "none" ? {} : { output: kept === "full" ? output : ChecksReceipt.tail(output, EXCERPT) }),
    } as const
    yield* lean.services.log.write(done)
    return {
      done,
      entry: ran
        ? { command: shown, level, state: ran.state, ...(ran.exit === undefined ? {} : { exit: ran.exit }) }
        : { command: shown, level, state: "not_run" as const, why: output },
      run: ran && { ...ran, command: shown, level, output, line: id },
    }
  })

  /** Quick checks, then the full ones if all passed; when a check changed files, all run a second time. */
  const checkAll = Effect.fnUntraced(function* (session: string, checks: Checks, start: ChecksFiles.Snapshot) {
    const configured = [
      ...checks.quick.map((command) => ({ command, level: "quick" as const })),
      ...checks.full.map((command) => ({ command, level: "full" as const })),
    ]
    const closed: string[] = []
    for (const { command } of configured) if (yield* denied(session, command)) closed.push(command)
    const why = closed.length ? yield* refusal(session, closed, checks) : undefined
    let files = start
    for (let pass = 1; ; pass++) {
      const done: Array<Effect.Success<ReturnType<typeof check>>> = []
      let changedBy = -1
      for (const item of configured) {
        if (item.level === "full" && done.some((result) => result.entry.state !== "passed")) break
        done.push(
          yield* check(session, item.command, item.level, checks, closed.includes(item.command) ? why : undefined),
        )
        const now = yield* scan(files)
        if (ChecksFiles.changed(files, now).length) changedBy = done.length - 1
        files = now
      }
      if (changedBy >= 0 && pass === 1) continue
      const skipped = configured.slice(done.length).map((item) => ({
        command: LeanSecrets.redact(item.command),
        level: item.level,
        state: "not_run" as const,
        why: "a quick check did not pass",
      }))
      // What still changed files in the second pass did not check the state the turn ends with.
      const stale = done.filter((result, index) => index <= changedBy && result.entry.state === "passed")
      for (const result of stale) yield* lean.services.log.write({ ...result.done, afterLastChange: false })
      return {
        files,
        runs: done.flatMap((result): CheckRun[] => (result.run ? [result.run] : [])),
        entries: [
          ...done.map((result) =>
            stale.includes(result)
              ? { ...result.entry, state: "not_run" as const, why: "passed, but files changed after it ran" }
              : result.entry,
          ),
          ...skipped,
        ],
      }
    }
  })

  /** The receipt of a turn whose checks never ran. */
  const unproven = Effect.fnUntraced(function* (
    session: string,
    turn: Pick<Turn, "checks" | "task" | "returns">,
    why: string,
    weakened: readonly string[] = [],
  ) {
    const result: CheckResult = {
      session,
      task: turn.task,
      receipt: ChecksReceipt.of({
        checks: (["quick", "full"] as const).flatMap((level) =>
          turn.checks[level].map((command) => ({
            command: LeanSecrets.redact(command),
            level,
            state: "not_run" as const,
            why,
          })),
        ),
        weakened,
        stopped: why,
      }),
      runs: [],
      returns: turn.returns,
    }
    yield* publish(result)
    yield* line(result)
  })

  /** Ends what an earlier process left open in a session: checks that still run in the log, and a turn without receipt. */
  const recover = Effect.fnUntraced(function* (session: string) {
    if (seen.has(session)) return
    seen.add(session)
    for (const found of yield* lean.services.log.lines(session)) {
      if (found.kind !== "check" || found.status !== "running") continue
      const { v: _v, seq: _seq, ...entry } = found
      // How long it ran is not known.
      yield* lean.services.log.write({ ...entry, took: 0, status: "failed", detail: RESTARTED })
    }
    const mark = yield* lean.ctx.storage.get(MARK + session)
    if (mark === undefined) return
    const task = at(mark, ["task"])
    yield* unproven(
      session,
      { checks: lean.settings().checks, task: typeof task === "number" ? task : 1, returns: 0 },
      RESTARTED,
    )
    yield* unmark(session)
  })

  const begin = Effect.fnUntraced(function* (session: string) {
    const earlier = turns.get(session)
    // Woken by its own background work: the same turn goes on.
    if (earlier?.waiting && !earlier.prompted) return
    turns.delete(session)
    const found = yield* info(session)
    // A subagent's changes are checked with the turn of the session that started it; the memory agent changes nothing.
    if (found.parentID || LeanOrigin.readBy(found) !== undefined) return
    yield* recover(session)
    // A queued message or background work came before the checks: this turn answers for that one, by its commands.
    const open = earlier && !earlier.done ? earlier : undefined
    // While background work runs, what it changed since the last look belongs to the next turn.
    const files = open ? open.files : earlier?.waiting ? earlier.checked : yield* scan(earlier?.checked)
    turns.set(session, {
      checks: open ? open.checks : lean.settings().checks,
      written: open ? open.written : yield* written,
      files,
      checked: open ? open.checked : files,
      task: (yield* lean.services.log.current(session)).task,
      returns: 0,
      done: false,
      waiting: false,
      prompted: false,
      worked: open?.worked ?? false,
      marked: open?.marked ?? false,
      background: earlier?.background ?? false,
    })
  })

  const edited = Effect.fnUntraced(function* (turn: Turn) {
    return turn.written !== (yield* written) || !isDeepStrictEqual(turn.checks, lean.settings().checks)
  })

  const finish = Effect.fnUntraced(function* (session: string, turn: Turn) {
    turn.done = true
    if (!turn.marked) return
    turn.marked = false
    yield* unmark(session)
  })

  const idle = Effect.fnUntraced(function* (event: SessionIdle) {
    const session: string = event.sessionID
    const turn = turns.get(session)
    if (!turn) return
    const own = event.background.filter((work) => work.sessionID === event.sessionID)
    turn.waiting = own.length > 0
    // A running subagent is still changing files; its end wakes the session. A shell may run for ever.
    if (own.some((work) => work.kind !== "shell")) return
    const now = yield* scan(turn.checked)
    const settled = turn.done && !ChecksFiles.changed(turn.checked, now).length
    turn.checked = now
    if (settled) return
    turn.done = false
    const task = (yield* lean.services.log.current(session)).task
    if (task !== turn.task) Object.assign(turn, { task, returns: 0 })
    const left = event.background.length > 0
    const mine = turn.worked || turn.background || left
    turn.background = left
    // After a failure was sent back, also a turn that undid its changes is checked again.
    if ((!mine || !ChecksFiles.changed(turn.files, now).length) && !turn.returns) return yield* finish(session, turn)
    const checks = turn.checks
    const all = yield* checkAll(session, checks, now)
    turn.checked = all.files
    const failed = all.runs.some((run) => run.state !== "passed")
    const back = failed && turn.worked && checks.mode === "return" && turn.returns < checks.max_returns
    if (back) turn.returns++
    const result: CheckResult = {
      session,
      task,
      receipt: ChecksReceipt.of({
        checks: all.entries,
        weakened: checks.warn_weakened_tests ? ChecksTests.weakened(turn.files, all.files) : [],
        edited: yield* edited(turn),
      }),
      runs: all.runs,
      returns: turn.returns,
    }
    yield* publish(result)
    if (!back) {
      yield* line(result)
      return yield* finish(session, turn)
    }
    const note = ChecksReceipt.sendBack(all.runs, turn.returns, checks.max_returns)
    if (turn.returns >= lean.settings().router.strong_after_failures)
      yield* lean.services.router.escalate(session, note)
    yield* lean.ctx.session.synthetic({
      sessionID: event.sessionID,
      text: note,
      description: `Checks failed, sent back (${turn.returns} of ${checks.max_returns})`,
      metadata: LeanOrigin.CHECKS,
    })
  })

  /** A turn that failed or was interrupted runs no check, and what it changed is not proven. */
  const broken = Effect.fnUntraced(function* (session: string, how: "failed" | "interrupted") {
    const turn = turns.get(session)
    if (!turn) return
    turns.delete(session)
    const now = yield* scan(turn.checked)
    const changed = ChecksFiles.changed(turn.files, now).length > 0 && (turn.worked || turn.background)
    const settled = turn.done && !ChecksFiles.changed(turn.checked, now).length
    if (!settled && (changed || turn.returns))
      yield* unproven(
        session,
        { ...turn, task: (yield* lean.services.log.current(session)).task },
        `the turn ${how === "failed" ? "failed" : "was interrupted"}`,
        turn.checks.warn_weakened_tests ? ChecksTests.weakened(turn.files, now) : [],
      )
    if (turn.marked) yield* unmark(session)
  })

  /** The checks never fail a turn: what goes wrong in them is logged. */
  const guarded = <E, R>(session: string, effect: Effect.Effect<void, E, R>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("checks failed to run", { sessionID: session, cause }),
      ),
    )

  yield* lean.provide("checks", {
    last: (session) => Effect.sync(() => latest.get(session)),
    results: Stream.fromPubSub(results),
    configured: () => lean.settings().checks.quick.length + lean.settings().checks.full.length > 0,
  })
  yield* lean.ctx.session
    .hook("prompt", (event) =>
      Effect.sync(() => {
        const turn = turns.get(event.sessionID)
        if (turn) turn.prompted = true
      }),
    )
    .pipe(Effect.orDie)
  yield* lean.ctx.tool
    .hook("execute.before", (event) =>
      READS.has(event.tool) ? Effect.void : guarded(event.sessionID, work(event.sessionID)),
    )
    .pipe(Effect.orDie)
  yield* lean.ctx.permission
    .hook("evaluate", (event) => {
      const probe = event.metadata?.[PROBE]
      if (typeof probe === "string")
        return Effect.sync(() => {
          if (event.effect !== "deny") allowed.add(probe)
          event.effect = "deny"
        })
      return event.action === "edit" || event.action === "shell"
        ? guarded(event.sessionID, work(event.sessionID))
        : Effect.void
    })
    .pipe(Effect.orDie)
  yield* lean.ctx.session
    .hook("experimental.step", (event) =>
      event.first ? guarded(event.sessionID, begin(event.sessionID)) : Effect.void,
    )
    .pipe(Effect.orDie)
  yield* lean.ctx.session
    .hook("experimental.idle.before", (event) => guarded(event.sessionID, idle(event)))
    .pipe(Effect.orDie)
  yield* lean.ctx.event
    .subscribe({ types: ["session.execution.failed", "session.execution.interrupted", "session.deleted"] })
    .pipe(
      Stream.runForEach((event) => {
        const session = event.data.sessionID
        if (event.type === "session.deleted")
          return Effect.sync(() => {
            turns.delete(session)
            latest.delete(session)
            seen.delete(session)
          }).pipe(Effect.andThen(unmark(session)))
        return guarded(session, broken(session, event.type === "session.execution.failed" ? "failed" : "interrupted"))
      }),
      Effect.forkScoped({ startImmediately: true }),
    )
})
