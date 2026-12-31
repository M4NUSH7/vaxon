export * as LeanBenchRun from "./run.js"

import { createHash } from "node:crypto"
import { appendFile, cp, mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { existsSync } from "node:fs"
import { decode, type Line, type Of } from "../../src/lines.js"
import { LeanSettings } from "../../src/settings.js"
import { LeanBenchArms } from "./arms.js"
import type { Result, Task } from "./index.js"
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
  const same = path.join(input.out, "bench.json")
  const { env: _, ...compared } = input.setup
  const hash = createHash("sha256")
    .update(JSON.stringify([compared, input.tasks]))
    .digest("hex")
  const recorded = existsSync(results)
  if (recorded && !(existsSync(same) && (await Bun.file(same).json()).hash === hash))
    throw new Error(`${input.out} already holds results of another setup or other tasks; name a new folder.`)
  await mkdir(input.out, { recursive: true })
  await Bun.write(same, JSON.stringify({ hash }))

  const before: Result[] = recorded
    ? (await Bun.file(results).text())
        .split("\n")
        .filter(Boolean)
        .map((text) => JSON.parse(text))
    : []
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
    spent: before.reduce((total, result) => total + priceOf(result), 0),
    dearest: Math.max(0, ...before.map(priceOf)),
    stopped: undefined as string | undefined,
  }
  const jobs = LeanBenchOrder.order(input.tasks, arms, input.runs, input.seed).slice(0, input.max)
  const kept = new Set(before.map((result) => named(result.task, result.setup, result.run)))
  const open = jobs.filter((job) => !kept.has(named(job.task.id, job.arm, job.run)))
  for (const job of open) {
    // A run is not started when one as dear as the dearest so far would go over the limit.
    if (limit !== undefined && (state.spent >= limit || state.spent + state.dearest > limit)) break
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
    const done = await execute(request).catch((error: unknown) => {
      const why = error instanceof Error ? error.message : String(error)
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
    await Bun.write(answers, LeanBenchRecords.jsonl([...state.stored.values()]))
    // Tokens without a price from a paid model: the limit could not be kept in the next runs.
    const called = done.models?.length ? done.models : [settings.model.split("#")[0]!]
    const free = price > 0 || !done.result.tokens ? [] : called
    const billed = billable([...new Set([...(done.unpriced ?? []), ...free])], paid)
    if (!billed.length) continue
    state.stopped = `Stopped: ${unknown(billed)}`
    break
  }
  return {
    results: state.done,
    summary: LeanBenchReport.summarize(state.done),
    /** Runs left out by the spending limit or the stop. */
    skipped: open.length - (state.done.length - before.length),
    /** Why the benchmark ended early: a run broke, or a paid model turned out to have no price. */
    ...(state.stopped ? { stopped: state.stopped } : {}),
  }
}

const priceOf = (result: Result) => Math.max(result.costUsd, result.listUsd)

const named = (task: string, arm: string, run: number) => `run ${run} of ${task} in arm ${arm}`

const billable = (models: readonly string[], paid: readonly string[]) =>
  models.filter((model) => paid.includes(model.split("/")[0]!))

const unknown = (models: readonly string[]) =>
  `${models.join(", ")} has no known price, so the spending limit cannot be kept`

/** One run: new folders, the real tool, the prompts in turn, then the task's own check, which the model never sees. */
export async function one(request: Request): Promise<Done> {
  const home = await LeanBenchTool.folder()
  try {
    return await inside(home, request)
  } finally {
    // A folder that stays, for example because Windows has it locked, is no reason to lose a paid run.
    await rm(home, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }).catch(() => undefined)
  }
}

async function inside(home: string, request: Request): Promise<Done> {
  const { task, arm, run } = request
  const project = path.join(home, "project")
  await mkdir(project, { recursive: true })
  for (const [file, text] of Object.entries(task.files)) await Bun.write(path.join(project, file), text)
  const settings = JSON.stringify(LeanBenchArms.settings(arm, request.setup), null, 2)
  await Bun.write(path.join(home, ".config/vaxon/vaxon.jsonc"), settings)
  await LeanBenchRecords.seed(project, request.replay)

  const turn = await work(home, project, request)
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

async function work(home: string, project: string, request: Request) {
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
        await tool.api("POST", `/api/session/${session}/prompt`, { text })
        await idle()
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
  const child = Bun.spawn(windows ? ["cmd.exe", "/d", "/s", "/c", `"${task.check}"`] : ["sh", "-c", task.check], {
    cwd: project,
    // The check may use the runtime the benchmark itself runs on.
    env: LeanBenchTool.withRuntime(env),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    windowsVerbatimArguments: true,
    detached: !windows,
  })
  const late = { killed: false }
  const timer = setTimeout(() => {
    late.killed = true
    void LeanBenchTool.kill(child)
  }, task.timeoutMs)
  const code = await child.exited
  clearTimeout(timer)
  return !late.killed && code === 0
}
