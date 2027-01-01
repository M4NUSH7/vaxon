export * as LeanBenchRun from "./run.js"

import { createHash, randomUUID } from "node:crypto"
import { appendFile, cp, mkdir, rename, rm, truncate, unlink } from "node:fs/promises"
import path from "node:path"
import { existsSync } from "node:fs"
import { decode, type Line, type Of } from "../../src/lines.js"
import { LeanSettings } from "../../src/settings.js"
import { LeanBenchArms } from "./arms.js"
import type { Result, Task } from "./index.js"
import { LeanBenchEnds } from "./ends.js"
import { LeanBenchOrder } from "./order.js"
import { LeanBenchRecords } from "./records.js"
import { LeanBenchReport } from "./report.js"
import { LeanBenchTool } from "./tool.js"

export interface Input {
  readonly tasks: readonly Task[]
  readonly setup: LeanBenchArms.Setup
  /** Folder for `results.jsonl`, `decisions.jsonl` and one folder with the log per run; the same one again goes on. */
  readonly out: string
  /** How often each task is run in each arm. */
  readonly runs: number
  readonly seed: number
  readonly arms?: readonly LeanBenchArms.Arm[]
  /** Real money all runs in this folder may cost, counted at the normal price so that it is never below. */
  readonly limitUsd?: number
  /** Only the first runs of the mixed order, for a price check. */
  readonly max?: number
  /** `decisions.jsonl` of an earlier benchmark, to replay its answers. */
  readonly decisions?: string
}

export interface Request extends LeanBenchOrder.Job {
  readonly setup: LeanBenchArms.Setup
  readonly out: string
  readonly offline: boolean
  readonly leftUsd?: number
  /** Stored answers to replay; empty for an arm without replay. */
  readonly replay: readonly Line[]
}

export interface Done {
  readonly result: Result
  readonly lines: readonly Line[]
  /** The models the run called; without it, the model its arm starts with counts. */
  readonly models?: readonly string[]
  /** The models that used tokens without a known price, also when others in the run had one. */
  readonly unpriced?: readonly string[]
}

/** A run that broke, with what its log says it cost; `usd` is missing when that cannot be told. */
export class Broken extends Error {
  constructor(
    cause: unknown,
    readonly usd?: number,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}

/** Runs the benchmark, one run at a time, and reports each arm. */
export async function bench(input: Input, execute: (request: Request) => Promise<Done> = one) {
  const arms = input.arms ?? LeanBenchArms.ARMS
  // Without one the memory is refused, and an arm would be compared without it.
  if (!input.setup.decisions.some((name) => name.trim()))
    throw new Error("Not started: setup.decisions names no model, so the arms with our memory would run without it.")
  const paid = LeanBenchArms.paid(input.setup)
  const limit = input.limitUsd
  if (limit !== undefined && !(Number.isFinite(limit) && limit > 0))
    throw new Error("The spending limit is an amount of US dollars above 0.")
  if (paid.length && limit === undefined)
    throw new Error(`Not started: ${paid.join(", ")} is not on this PC, so a spending limit is needed.`)
  const unpriced = LeanBenchArms.unpriced(input.setup)
  if (unpriced.length) throw new Error(`Not started: ${unknown(unpriced)}`)
  const problems = input.tasks.flatMap(LeanBenchArms.refused)
  if (problems.length) throw new Error(problems.join("\n"))
  // The tool only warns about a refused setting and goes on without the feature.
  for (const arm of arms) {
    const value = LeanBenchArms.settings(arm, input.setup).lean
    const [problem] = LeanSettings.resolve([{ scope: "user", value }]).problems
    if (problem) throw new Error(`Not started: arm ${arm}: ${problem}`)
  }
  const results = path.join(input.out, "results.jsonl")
  const answers = path.join(input.out, "decisions.jsonl")
  const broken = path.join(input.out, "broken.jsonl")
  const mark = path.join(input.out, "open.json")
  const same = path.join(input.out, "bench.json")
  const { env: _, ...compared } = input.setup
  const hash = createHash("sha256")
    .update(JSON.stringify([compared, input.tasks]))
    .digest("hex")
  // Money of a run that broke or was killed belongs to its setup as much as a result does.
  const recorded = [results, broken, mark].some((file) => existsSync(file))
  if (recorded && !(existsSync(same) && (await Bun.file(same).json()).hash === hash))
    throw new Error(`${input.out} already holds results of another setup or other tasks; name a new folder.`)
  await mkdir(input.out, { recursive: true })
  await Bun.write(same, JSON.stringify({ hash }))

  const before: Result[] = await saved(results)
  // Money of runs that broke is gone, though those runs are not in the results and are run again.
  const lost: LeanBenchReport.Lost[] = await saved(broken)
  const kept = new Set(before.map((result) => named(result.task, result.setup, result.run)))
  // A run that was open when the benchmark was killed: its bound counts, unless the run was written down before the kill.
  const left: LeanBenchReport.Lost | undefined = existsSync(mark) ? await Bun.file(mark).json() : undefined
  const over = left && (kept.has(named(left.task, left.arm, left.run)) || lost.some((run) => run.id === left.id))
  const killed = over ? undefined : left
  if (killed) {
    await appendFile(broken, LeanBenchRecords.jsonl([killed]))
    lost.push(killed)
  }
  await unmark(mark)
  const sources = [...(input.decisions ? [input.decisions] : []), ...(existsSync(answers) ? [answers] : [])]
  const earlier = (await Promise.all(sources.map((file) => Bun.file(file).text()))).flatMap((text) => text.split("\n"))
  const state = {
    stored: LeanBenchRecords.remember(
      new Map<string, Of<"decision">>(),
      earlier.flatMap((text) => {
        const line = decode(text)
        return line._tag === "Some" ? [line.value] : []
      }),
    ),
    done: [...before],
    spent: [...before.map(priceOf), ...lost.map((run) => run.usd)].reduce((total, usd) => total + usd, 0),
    // A known price of a broken run is at least what one run can cost; an upper bound says nothing about that.
    dearest: Math.max(0, ...before.map(priceOf), ...lost.filter((run) => run.known).map((run) => run.usd)),
    stopped: undefined as string | undefined,
  }
  const jobs = LeanBenchOrder.order(input.tasks, arms, input.runs, input.seed).slice(0, input.max)
  // A run is not started when one as dear as the dearest so far would go over the limit.
  const full = () => limit !== undefined && (state.spent >= limit || state.spent + state.dearest > limit)
  if (killed) {
    const run = named(killed.task, killed.arm, killed.run).replace("run", "Run")
    const more = full() ? "; a higher limit is needed to go on" : ""
    process.stderr.write(
      `${run} was open when the benchmark was killed, so $${killed.usd.toFixed(4)} is counted for it${more}.\n`,
    )
  }
  const open = jobs.filter((job) => !kept.has(named(job.task.id, job.arm, job.run)))
  for (const job of open) {
    if (full()) break
    const settings = LeanBenchArms.settings(job.arm, input.setup)
    const replays = "decision" in settings.lean
    const request: Request = {
      ...job,
      setup: input.setup,
      out: input.out,
      offline: !paid.length,
      ...(limit === undefined ? {} : { leftUsd: limit - state.spent }),
      replay: replays ? [...state.stored.values()] : [],
    }
    const bound = {
      id: randomUUID(),
      task: job.task.id,
      arm: job.arm,
      run: job.run,
      usd: request.leftUsd ?? state.dearest,
      known: false,
    }
    // Under another name first, so that a kill leaves the whole file or none.
    await Bun.write(`${mark}.new`, JSON.stringify(bound))
    await rename(`${mark}.new`, mark)
    const done = await execute(request).catch(async (error: unknown) => {
      const why = error instanceof Error ? error.message : String(error)
      if (error instanceof Broken) {
        const run = error.usd === undefined ? bound : { ...bound, usd: error.usd, known: true }
        lost.push(run)
        await appendFile(broken, LeanBenchRecords.jsonl([run]))
      }
      await unmark(mark)
      state.stopped = `Stopped: ${named(job.task.id, job.arm, job.run)} broke: ${why}`
      return undefined
    })
    if (!done) break
    const price = priceOf(done.result)
    state.spent += price
    state.dearest = Math.max(state.dearest, price)
    state.done.push(done.result)
    state.stored = LeanBenchRecords.remember(state.stored, done.lines)
    await appendFile(results, LeanBenchRecords.jsonl([done.result]))
    await unmark(mark)
    await Bun.write(answers, LeanBenchRecords.jsonl([...state.stored.values()]))
    // Tokens without a price from a paid model: the limit could not be kept in the next runs.
    const called = done.models?.length ? done.models : [settings.model.split("#")[0]!]
    const free = price > 0 || !done.result.tokens ? [] : called
    const billed = billable([...new Set([...(done.unpriced ?? []), ...free])], paid)
    if (!billed.length) continue
    state.stopped = `Stopped: ${unknown(billed)}`
    break
  }
  const line = LeanBenchReport.broken(lost)
  // The command line prints the arms only, so this line is written here.
  if (line) process.stderr.write(`${line}\n`)
  return {
    results: state.done,
    summary: LeanBenchReport.summarize(state.done),
    /** Runs left out by the spending limit or the stop. */
    skipped: open.length - (state.done.length - before.length),
    /** Why the benchmark ended early: a run broke, or a paid model turned out to have no price. */
    ...(state.stopped ? { stopped: state.stopped } : {}),
    ...(line ? { broken: line } : {}),
  }
}

/** The lines of a file of the results; a last one that a kill cut off is removed from it. */
async function saved(file: string) {
  if (!existsSync(file)) return []
  const text = await Bun.file(file).text()
  const whole = text.slice(0, text.lastIndexOf("\n") + 1)
  const rest = text.slice(whole.length)
  if (rest && readable(rest)) await appendFile(file, "\n")
  else if (rest) {
    await truncate(file, Buffer.byteLength(whole))
    process.stderr.write(`The last line of ${path.basename(file)} was cut off and is removed.\n`)
  }
  const lines = (rest && readable(rest) ? text : whole).split("\n").filter(Boolean)
  if (!lines.every(readable)) throw new Error(`${file} has a line that cannot be read.`)
  return lines.map((line) => JSON.parse(line))
}

function readable(line: string) {
  try {
    JSON.parse(line)
    return true
  } catch {
    return false
  }
}

/** Removes the mark of an open run; one that stays does no harm, since the next start finds its run written down. */
async function unmark(mark: string) {
  for (const file of [mark, `${mark}.new`]) await unlink(file).catch(() => undefined)
}

const priceOf = (result: Pick<Result, "costUsd" | "listUsd">) => Math.max(result.costUsd, result.listUsd)

const named = (task: string, arm: string, run: number) => `run ${run} of ${task} in arm ${arm}`

const billable = (models: readonly string[], paid: readonly string[]) =>
  models.filter((model) => paid.includes(model.split("/")[0]!))

const unknown = (models: readonly string[]) =>
  `${models.join(", ")} has no known price, so the spending limit cannot be kept`

/** How many prompts of a run were sent, and whether the turn of the last one has not ended. */
interface Asked {
  prompts: number
  open: boolean
}

/** One run: new folders, the real tool, the prompts in turn, then the task's own check, which the model never sees. */
export async function one(request: Request): Promise<Done> {
  const home = await LeanBenchTool.folder()
  const asked: Asked = { prompts: 0, open: false }
  try {
    return await inside(home, request, asked)
  } catch (error) {
    // The log is in the folder of the run, so it is read before that folder goes.
    throw new Broken(error, await cost(home, request, asked))
  } finally {
    // A folder that stays, for example because Windows has it locked, is no reason to lose a paid run.
    await rm(home, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }).catch(() => undefined)
  }
}

/** What a broken run cost by its log, priced as a run that ended; nothing when a part of it is not known. */
async function cost(home: string, request: Request, asked: Asked) {
  try {
    // Inside a turn a call can be open that the log does not show, as one of the strong model for a decision.
    if (asked.open || (await LeanBenchRecords.unanswered(LeanBenchTool.calls(home)))) return undefined
    const lines = await LeanBenchTool.log(path.join(home, "project"))
    const stops = lines.filter((line) => line.kind === "stop")
    // Each prompt ends a turn of the main session, so with fewer ends the log is missing or not whole.
    if (stops.filter((line) => !line.parentId).length < asked.prompts) return undefined
    const running = lines.some(
      (line) =>
        line.kind === "model" &&
        line.purpose === "work" &&
        !stops.some((stop) => stop.session === line.session && stop.seq > line.seq),
    )
    const decisions = await LeanBenchRecords.calls(LeanBenchTool.calls(home))
    // The tool is gone, so the log stands in for its list of sessions.
    const sessions = [...new Set(lines.map((line) => line.session))].map(
      (id) =>
        ({
          id,
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        }) as unknown as LeanBenchRecords.Listed,
    )
    // A call that was cut off has no price; a decision of the strong model that failed with an error did not answer.
    const open = lines.some(
      (line) =>
        line.kind === "model" &&
        line.costUsd === undefined &&
        line.listUsd === undefined &&
        !(line.purpose === "decision_fallback" && line.status !== "timeout" && line.error),
    )
    const unpriced = LeanBenchRecords.unpriced(sessions, lines, decisions)
    if (running || open || billable(unpriced, LeanBenchArms.paid(request.setup)).length) return undefined
    return priceOf(LeanBenchRecords.measure(sessions, lines, decisions))
  } catch {
    return undefined
  }
}

async function inside(home: string, request: Request, asked: Asked): Promise<Done> {
  const { task, arm, run } = request
  const project = path.join(home, "project")
  await mkdir(project, { recursive: true })
  for (const [file, text] of Object.entries(task.files)) await Bun.write(path.join(project, file), text)
  const settings = JSON.stringify(LeanBenchArms.settings(arm, request.setup), null, 2)
  await Bun.write(path.join(home, ".config/vaxon/vaxon.jsonc"), settings)
  await LeanBenchRecords.seed(project, request.replay)

  const turn = await work(home, project, request, asked)
  const lines = await LeanBenchRecords.read(project)
  const decisions = await LeanBenchRecords.calls(LeanBenchTool.calls(home))

  const kept = path.join(request.out, "runs", `${task.id}-${arm}-${run}`)
  await mkdir(kept, { recursive: true })
  if (existsSync(path.join(project, ".lean")))
    await cp(path.join(project, ".lean"), path.join(kept, ".lean"), { recursive: true })

  const stopped = turn.failure === "timeout" || turn.failure === "limit"
  const passed = !stopped && (await check(task, project, LeanBenchTool.environment(home)))
  return {
    result: {
      task: task.id,
      setup: arm,
      run,
      passed,
      ...LeanBenchRecords.measure(turn.sessions, lines, decisions),
      tookMs: turn.tookMs,
      ...(turn.failure ? { failure: turn.failure } : {}),
    },
    lines,
    models: LeanBenchRecords.called(turn.sessions, lines),
    unpriced: LeanBenchRecords.unpriced(turn.sessions, lines, decisions),
  }
}

async function work(home: string, project: string, request: Request, asked: Asked) {
  const tool = await LeanBenchTool.start({ home, project, env: request.setup.env, offline: request.offline })
  try {
    const list = async (cursor?: string): Promise<LeanBenchRecords.Listed[]> => {
      const page = await tool.api("GET", `/api/session?limit=200${cursor ? `&cursor=${cursor}` : ""}`)
      return [...page.data, ...(page.cursor.next && page.data.length ? await list(page.cursor.next) : [])]
    }
    const active = async () => Object.keys((await tool.api("GET", "/api/session/active")).data)
    const session = (await tool.api("POST", "/api/session", { location: { directory: project } })).data.id as string

    const calls = () => LeanBenchRecords.calls(LeanBenchTool.calls(home))
    const paid = LeanBenchArms.paid(request.setup)

    const started = Date.now()
    const over = new AbortController()
    const reached = async () => {
      if (Date.now() - started > request.task.timeoutMs) return "timeout" as const
      if (request.leftUsd === undefined) return undefined
      const spent = (await list()).reduce((total, item) => total + item.cost, LeanBenchRecords.usd(await calls()))
      return spent > request.leftUsd ? ("limit" as const) : undefined
    }
    /** Without a price for what was used, the limit could not be kept in the next turn. */
    const bare = async () => {
      const models = LeanBenchRecords.unpriced(await list(), await LeanBenchRecords.read(project), await calls())
      return billable(models, paid).length ? ("limit" as const) : undefined
    }
    const idle = async () => {
      // A subagent in the background wakes the session again, so idle once is not the end.
      do await tool.api("POST", `/api/experimental/session/${session}/wait`, undefined, over.signal)
      while ((await active()).length)
    }
    const turns = async () => {
      for (const [index, text] of request.task.prompts.entries()) {
        const stop = index ? ((await reached()) ?? (await bare())) : undefined
        if (stop || over.signal.aborted) return stop
        for (const [file, text] of Object.entries(request.task.turns?.[index] ?? {}))
          await Bun.write(path.join(project, file), text)
        asked.prompts++
        asked.open = true
        await tool.api("POST", `/api/session/${session}/prompt`, { text })
        await idle()
        asked.open = false
      }
      return undefined
    }
    const watch = async () => {
      while (!over.signal.aborted) {
        const stop = await reached()
        if (stop) return stop
        await Bun.sleep(200)
      }
      return undefined
    }
    const ended = turns()
    const stopped = await Promise.race([ended, watch()]).finally(() => over.abort())
    const tookMs = Date.now() - started
    if (stopped) {
      await ended.catch(() => undefined)
      for (const id of new Set([session, ...(await active())])) await tool.api("POST", `/api/session/${id}/interrupt`)
    }
    const outcome = (await tool.api("GET", `/api/session/${session}`)).data.outcome
    const failure = stopped ?? (outcome === "succeeded" ? undefined : ("failed" as const))
    return { sessions: await list(), tookMs, failure }
  } finally {
    await tool.stop()
  }
}

/** Runs the task's check in the project folder, without any key; exit code 0 is a pass. */
export async function check(task: Task, project: string, env: Record<string, string | undefined>) {
  const windows = process.platform === "win32"
  const programs = LeanBenchEnds.group()
  const child = Bun.spawn(windows ? ["cmd.exe", "/d", "/s", "/c", `"${task.check}"`] : ["sh", "-c", task.check], {
    cwd: project,
    // The check may use the runtime the benchmark itself runs on.
    env: { ...LeanBenchTool.withRuntime(env), ...programs.options.env },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    windowsVerbatimArguments: true,
    detached: programs.options.detached,
  })
  programs.add(child)
  const late = Promise.withResolvers<undefined>()
  const timer = setTimeout(() => late.resolve(undefined), task.timeoutMs)
  const code = await Promise.race([child.exited, late.promise])
  clearTimeout(timer)
  await programs.end()
  return code === 0
}
