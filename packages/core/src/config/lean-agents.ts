export * as ConfigLeanAgents from "./lean-agents.js"

import { AgentFile } from "@vaxon/lean/agent-file"
import { LeanAgents } from "@vaxon/lean/agents/index"
import { LeanSettings } from "@vaxon/lean/settings"
import { Document, Info, type Entry } from "@vaxon/schema/config"
import { ConfigAgent } from "@vaxon/schema/config/agent"
import { Model } from "@vaxon/schema/model"
import { FSUtil } from "@vaxon/util/fs-util"
import { Effect, Option, Result, SchemaIssue, SchemaParser } from "effect"
import { type ParseError, parse } from "jsonc-parser"
import path from "path"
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
  // The last good version of a file stays in force while its text is wrong.
  const good = new Map<string, Loaded>()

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
    const name = path
      .relative(root, file)
      .replaceAll("\\", "/")
      .replace(new RegExp(`^(${directories.join("|")})/`), "")
      .replace(/\.jsonc$/, "")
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
    const problems: string[] = []

    const load = Effect.fnUntraced(function* (root: string, file: string) {
      const result = yield* read(root, file).pipe(
        Effect.catch((error) => Effect.succeed(Result.fail([`${file}: could not be read: ${error.message}`]))),
      )
      if (Result.isSuccess(result)) good.set(file, result.success)
      else problems.push(...result.failure)
      const loaded = good.get(file)
      // An agent whose limits cannot be read must not run without them.
      const name = path.basename(file, ".jsonc")
      if (!loaded) return { file, name, info: ConfigAgent.Info.make({ disabled: true }) }
      files.set(loaded.name, loaded.file)
      return { file, name: loaded.name, info: info(loaded), systemPath: loaded.systemPath }
    })

    const add = Effect.fnUntraced(function* (entry: Entry, documents: readonly Document[]) {
      if (!on || entry.type !== "directory") return documents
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

function info(loaded: Loaded) {
  const file = loaded.file
  const model = file.model === undefined || file.model === "auto" ? undefined : Model.Ref.parse(file.model)
  const system = loaded.system ?? file.system
  return ConfigAgent.Info.make({
    ...(file.description === undefined ? {} : { description: file.description }),
    ...(file.mode === undefined ? {} : { mode: file.mode }),
    ...(file.hidden === undefined ? {} : { hidden: file.hidden }),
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
    ...(file.limits?.steps === undefined ? {} : { steps: file.limits.steps }),
    ...(file.options === undefined ? {} : { request: { body: { ...file.options } } }),
    permissions: [...LeanAgents.permissions(file)],
  })
}
