export * as ConfigLeanAgents from "./lean-agents.js"

import { AgentFile } from "@vaxon/lean/agent-file"
import { LeanAgents } from "@vaxon/lean/agents/index"
import { LeanSettings } from "@vaxon/lean/settings"
import { Document, Info, type Entry } from "@vaxon/schema/config"
import { Agent } from "@vaxon/schema/agent"
import { ConfigAgent } from "@vaxon/schema/config/agent"
import { Model } from "@vaxon/schema/model"
import type { Permission } from "@vaxon/schema/permission"
import { FSUtil } from "@vaxon/util/fs-util"
import { Effect, Option, Result, SchemaIssue, SchemaParser } from "effect"
import { type ParseError, parse } from "jsonc-parser"
import path from "path"
import { Config } from "../config.js"
import { Lean } from "../lean.js"
import { AbsolutePath } from "../schema.js"

const decode = SchemaParser.decodeUnknownResult(AgentFile, { errors: "all", onExcessProperty: "error" })
const issues = SchemaIssue.makeFormatterStandardSchemaV1()

interface Loaded {
  readonly name: string
  readonly file: AgentFile
  readonly system?: string
  /** A text file that only holds the instructions of this agent. */
  readonly systemPath?: string
}

// [SOT:seam:agent-files] agents written as `agents/<name>.jsonc`, next to the Markdown ones
export const make = Effect.fn("ConfigLeanAgents.make")(function* (
  fs: FSUtil.Interface,
  directories: readonly string[],
) {
  const lean = Option.getOrUndefined(yield* Effect.serviceOption(Lean.Service))
  const config = yield* Config.Service
  // The last good version of a file stays in force while its text is wrong.
  const good = new Map<string, Loaded>()

  const nameOf = (root: string, file: string) =>
    path
      .relative(root, file)
      .replaceAll("\\", "/")
      .replace(new RegExp(`^(${directories.join("|")})/`), "")
      .replace(/\.jsonc$/, "")

  const read = Effect.fnUntraced(function* (root: string, file: string) {
    const errors: ParseError[] = []
    const text = (yield* fs.readFileStringSafe(file)) ?? ""
    const input: unknown = parse(text, errors, { allowTrailingComma: true })
    if (errors.length) return Result.fail([`${file}: this is not valid JSON with comments`])
    const decoded = decode(input)
    if (Result.isFailure(decoded))
      return Result.fail(
        issues(decoded.failure).issues.map(
          (issue) =>
            `${file}: ${(issue.path ?? []).map((part) => String(typeof part === "object" ? part.key : part)).join(".")}: ${issue.message}`,
        ),
      )
    const name = nameOf(root, file)
    const systemFile = decoded.success.system_file
    if (systemFile === undefined) return Result.succeed<Loaded>({ name, file: decoded.success })
    const systemPath = path.resolve(path.dirname(file), systemFile)
    if (!FSUtil.contains(root, systemPath))
      return Result.fail([`${file}: system_file: "${systemFile}" is outside ${root}. Allowed: a file inside it`])
    const system = yield* fs.readFileStringSafe(systemPath)
    if (system === undefined) return Result.fail([`${file}: system_file: there is no file ${systemPath}`])
    return Result.succeed<Loaded>({ name, file: decoded.success, system: system.trim(), systemPath })
  })

  /** Starts one loading pass; `add` completes the documents of one entry, `finish` hands the files to the features. */
  return Effect.fnUntraced(function* () {
    // The settings that switch this on arrive with the same event as the files.
    if (lean) yield* lean.refresh
    const on = lean !== undefined && LeanSettings.enabled(lean.settings()).agents
    const files = new Map<string, AgentFile>()
    const entries = on ? (yield* Config.view(config)).entries : []
    const settings = entries.flatMap((entry) => (entry.type === "document" ? (entry.info.permissions ?? []) : []))
    // What the documents before a file say about its agent comes before the rules of that file.
    const earlier = new Map<string, ConfigAgent.Info["permissions"]>()
    const problems: string[] = []

    const load = Effect.fnUntraced(function* (root: string, file: string) {
      const result = yield* read(root, file).pipe(
        Effect.catch((error) => Effect.succeed(Result.fail([`${file}: could not be read: ${error.message}`]))),
      )
      if (Result.isSuccess(result)) good.set(file, result.success)
      else problems.push(...result.failure)
      const loaded = good.get(file)
      // An agent whose limits cannot be read must not run without them.
      if (!loaded) return { file, name: nameOf(root, file), info: ConfigAgent.Info.make({ disabled: true }) }
      // The rules of a second file with this name would pass for general ones, so then the hook asks alone.
      const before = files.get(loaded.name)
      const general = before
        ? undefined
        : [
            ...Agent.Info.default(Agent.ID.make(loaded.name)).permissions,
            ...settings,
            ...(earlier.get(loaded.name) ?? []),
          ]
      const counts = before ? tighter(before, loaded.file) : loaded.file
      const granted = said(counts)
      for (const item of said(loaded.file))
        if (!granted.includes(item))
          problems.push(`${file}: ${item} does not count, an earlier file of agent ${loaded.name} is stricter`)
      files.set(loaded.name, counts)
      return { file, name: loaded.name, info: info(loaded, counts, general), systemPath: loaded.systemPath }
    })

    const add = Effect.fnUntraced(function* (entry: Entry, documents: readonly Document[]) {
      if (!on) return documents
      for (const document of documents)
        for (const [name, agent] of Object.entries(document.info.agents ?? {}))
          earlier.set(name, [...(earlier.get(name) ?? []), ...(agent.permissions ?? [])])
      if (entry.type !== "directory") return documents
      const found = yield* fs
        .scan(`{${directories.join(",")}}/**/*.jsonc`, {
          cwd: entry.path,
          absolute: true,
          dot: true,
          symlink: true,
          ignore: FSUtil.ignoreGlobs,
        })
        .pipe(Effect.orElseSucceed(() => []))
      const agents = yield* Effect.forEach(found.toSorted(), (file) => load(entry.path, file))
      const texts = agents.flatMap((agent) => ("systemPath" in agent && agent.systemPath ? [agent.systemPath] : []))
      return [
        // The instructions of an agent are not an agent of their own.
        ...documents.filter((document) => !document.path || !texts.includes(path.resolve(document.path))),
        ...agents.map(
          (agent) =>
            new Document({
              type: "document",
              path: AbsolutePath.make(agent.file),
              info: Info.make({ agents: { [agent.name]: agent.info } }),
            }),
        ),
      ]
    })

    return { add, finish: Effect.suspend(() => lean?.agentFiles(files, problems) ?? Effect.void) }
  })
})

const LISTS = ["tools", "skills", "agents", "allowed_models"] as const
const RULES = ["shell", "edit"] as const

/** Two files for one agent: the later one may lower a limit and shorten a list, and never the other way round. */
function tighter(earlier: AgentFile, later: AgentFile): AgentFile {
  const both = <A>(one: A | undefined, other: A | undefined, join: (one: A, other: A) => A) =>
    one === undefined || other === undefined ? (one ?? other) : join(one, other)
  const shorter = (one: readonly string[], other: readonly string[]) => other.filter((item) => one.includes(item))
  const rules = (one: NonNullable<AgentFile["shell"]>, other: NonNullable<AgentFile["shell"]>) => ({
    allow: shorter(one.allow ?? [], other.allow ?? []),
    // Without its question, a pattern could fall under a wider one that is allowed.
    ask: [...(one.ask ?? []), ...shorter(one.allow ?? [], other.ask ?? [])],
  })
  const limits = (["minutes", "dollars", "steps"] as const).map(
    (name) => [name, both(earlier.limits?.[name], later.limits?.[name], Math.min)] as const,
  )
  const strict = {
    ...Object.fromEntries(LISTS.map((name) => [name, both<readonly string[]>(earlier[name], later[name], shorter)])),
    ...Object.fromEntries(RULES.map((name) => [name, both(earlier[name], later[name], rules)])),
    limits: Object.fromEntries(limits.filter(([, value]) => value !== undefined)),
    hidden: earlier.hidden || later.hidden,
    memory: earlier.memory === "none" ? earlier.memory : (later.memory ?? earlier.memory),
  }
  return {
    ...earlier,
    ...later,
    ...Object.fromEntries(Object.entries(strict).filter(([, value]) => value !== undefined)),
  }
}

/** Every entry and limit of a file that a stricter one can take away. */
const said = (file: AgentFile) => [
  ...LISTS.flatMap((name) => (file[name] ?? []).map((item) => `${name}: ${item}`)),
  ...RULES.flatMap((name) =>
    (["allow", "ask"] as const).flatMap((kind) => (file[name]?.[kind] ?? []).map((item) => `${name}.${kind}: ${item}`)),
  ),
  ...Object.entries(file.limits ?? {}).map(([name, value]) => `limits.${name}: ${value}`),
  ...(file.memory ? [`memory: ${file.memory}`] : []),
]

/** `counts` is the file with what an earlier one of the same agent takes away from it. */
function info(loaded: Loaded, counts: AgentFile, general: Permission.Ruleset | undefined) {
  const file = loaded.file
  const model = file.model === undefined || file.model === "auto" ? undefined : Model.Ref.parse(file.model)
  const system = loaded.system ?? file.system
  return ConfigAgent.Info.make({
    ...(file.description === undefined ? {} : { description: file.description }),
    ...(file.mode === undefined ? {} : { mode: file.mode }),
    ...(file.hidden === undefined ? {} : { hidden: counts.hidden }),
    ...(model
      ? {
          model: {
            providerID: model.providerID,
            model: model.id,
            ...(model.variant ? { variant: model.variant } : {}),
          },
        }
      : {}),
    ...(system === undefined ? {} : { system }),
    ...(file.limits?.steps === undefined ? {} : { steps: counts.limits?.steps }),
    ...(file.options === undefined ? {} : { request: { body: { ...file.options } } }),
    permissions: [...LeanAgents.permissions(counts, general)],
  })
}
