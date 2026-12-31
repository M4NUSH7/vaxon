export * as LeanTrust from "./index.js"

import type { Info } from "@vaxon/schema/config"
import { Context, Effect, Schema } from "effect"
import { parse, visit } from "jsonc-parser"
import path from "node:path"
import { redact } from "../secrets.js"
import { at, type Settings } from "../settings.js"

/** What a person sees before the settings of a project load. */
export const Question = Schema.Struct({
  /** Of exactly the files that are named; the answer has to give it back. */
  hash: Schema.String,
  project: Schema.String,
  files: Schema.Array(Schema.String),
  /** What they would start or change, one line each. */
  starts: Schema.Array(Schema.String),
  /** Earlier settings of this project have a yes and stay in force in this session. */
  changed: Schema.Boolean,
})
export type Question = typeof Question.Type

/** The hash of a question that nobody can answer: the project has too many files to check. */
export const UNCHECKED = "unchecked"

/** Set in every shell command that the tool starts, and so in all that such a command starts. */
export const AGENT_SHELL = "VAXON_AGENT_SHELL"

/** Whether this process was started from a shell of the tool, where an agent and not a person would give the yes. */
export const inAgentShell = (env: Readonly<Record<string, string | undefined>> = process.env) => !!env[AGENT_SHELL]

/** Whether the engine runs on this PC. One on another PC answers for its own files, not for those here. */
export const sameMachine = (url: string | undefined) =>
  url === undefined || /^(localhost|127(\.\d+){3}|\[::1\])$/.test(new URL(url).hostname)

/** Whether a project's plugins and themes for the interface may load, by what the engine says about its settings. */
export const opens = (
  answer: { readonly question?: unknown; readonly settings: Pick<Settings, "trust"> },
  local: boolean,
  env: Readonly<Record<string, string | undefined>> = process.env,
) => {
  if (answer.question) return false
  if (!answer.settings.trust.enabled) return true
  // With this variable the engine does not look at the project at all, so nobody was asked.
  const unread = env.VAXON_CONFIG_PROJECT_DISABLE ?? env.VAXON_DISABLE_PROJECT_CONFIG
  return local && unread !== "1" && unread?.toLowerCase() !== "true"
}

export interface Trust {
  readonly question: Effect.Effect<Question | undefined>
  /** False when the files are no longer those of this hash. */
  readonly allow: (hash: string) => Effect.Effect<boolean>
}

export interface Gate {
  /** Gets one line when the settings of a project were not loaded. */
  readonly notice: (line: string) => void
}

// [SOT:seam:trust] the command line tool sets this for its server; without it a project's settings load as in stock
export const Current = Context.Reference<Gate | undefined>("@vaxon/Config/Trust", { defaultValue: () => undefined })

/** Whether a project has to be trusted, by the "lean" sections of the user's own files, lowest priority first. */
export const enabled = (sections: readonly unknown[]) =>
  // Only `false` switches it off: a mistake must not open the door.
  sections.map((section) => at(section, ["trust", "enabled"])).findLast((value) => value !== undefined) !== false

export interface Loaded {
  /** Settings files of the project with what they say. */
  readonly documents: readonly { readonly path?: string; readonly info: Info }[]
  /** Files below its settings folders, each with the folder it belongs to. */
  readonly files: readonly { readonly root: string; readonly file: string }[]
  /** The settings files as written; `value` is what a `{env:...}` or `{file:...}` in them stands for. */
  readonly texts?: readonly Text[]
}

export interface Text {
  readonly text: string
  readonly value: (token: string) => string
}

const TOKEN = /\{file:((?:\{env:[^}]+\}|[^}])+)\}|\{env:([^}]+)\}/g

/** What one `{env:...}` or `{file:...}` names. */
export const reference = (token: string) =>
  token.startsWith("{env:") ? { variable: token.slice(5, -1) } : { file: token.slice(6, -1) }

/** The variables and files that the text of a settings file takes in. A file in a comment line is never read. */
export const references = (text: string): readonly { readonly variable?: string; readonly file?: string }[] =>
  [...text.matchAll(TOKEN)].flatMap(({ 0: token, index }) => {
    const { variable, file } = reference(token)
    if (file === undefined) return [{ variable }]
    if (
      text
        .slice(text.lastIndexOf("\n", index - 1) + 1, index)
        .trimStart()
        .startsWith("//")
    )
      return []
    return [{ file }, ...[...file.matchAll(TOKEN)].map((inner) => reference(inner[0]))]
  })

/** Turns what the settings say back into what their text says, so that no value of a variable or a file is shown. */
function spelled(texts: readonly Text[]) {
  const strings = new Map<string, string>()
  const values = new Map<string, string>()
  for (const { text, value } of texts) {
    const note = (_: unknown, offset: number, length: number) => {
      const written = text.slice(offset, offset + length)
      if (!written.startsWith('"') || !written.match(TOKEN)) return
      const read = written.replace(TOKEN, (token) => JSON.stringify(value(token)).slice(1, -1))
      // The text may be broken, and is shown all the same.
      strings.set(parse(read), parse(written))
    }
    visit(text, { onLiteralValue: note, onObjectProperty: note }, { allowTrailingComma: true })
    // For a string that was changed after the reading; a short value would match ordinary text.
    for (const [token] of text.matchAll(TOKEN)) if (value(token).length >= 8) values.set(value(token), token)
  }
  const longest = [...values].toSorted(([left], [right]) => right.length - left.length)
  return (item: string) =>
    strings.get(item) ?? longest.reduce((current, [value, token]) => current.replaceAll(value, token), item)
}

/** Names what the settings of a project would start or change. */
export function describe(project: string, { documents, files, texts = [] }: Loaded): string[] {
  const show = spelled(texts)
  const command = (parts: readonly string[]) => parts.map(show).join(" ")
  const all = <A>(read: (info: Info) => Readonly<Record<string, A>> | undefined) =>
    documents.flatMap((document) => Object.entries(read(document.info) ?? {}))
  const below = (names: readonly string[]) => [
    ...new Set(
      files.flatMap(({ root, file }) => {
        const [kind, name] = path.relative(root, file).split(path.sep)
        return kind && name && names.includes(kind) ? [name] : []
      }),
    ),
  ]
  const named = (kind: string, names: readonly string[]) =>
    names.length ? [`${kind}: ${names.map(show).join(", ")}`] : []
  const plugins = documents.flatMap((document) =>
    (document.info.plugins ?? []).map((plugin) => (typeof plugin === "string" ? plugin : plugin.package)),
  )
  const formatters = documents.flatMap((document) =>
    typeof document.info.formatter === "object" ? Object.entries(document.info.formatter) : [],
  )
  const rules = documents.flatMap((document) => [
    ...(document.info.permissions ?? []),
    ...Object.values(document.info.agents ?? {}).flatMap((agent) => agent.permissions ?? []),
  ])
  const checks = documents.flatMap((document) =>
    ["quick", "full"].flatMap((name) => {
      const commands = at(document.info.lean, ["checks", name])
      return Array.isArray(commands) ? commands.filter((item) => typeof item === "string") : []
    }),
  )
  const packages = new Map<string, Set<string>>()
  for (const { root, file } of files) {
    const parts = path.relative(root, file).split(path.sep)
    const index = parts.indexOf("node_modules")
    if (index < 0 || index === parts.length - 1) continue
    const folder = path.join(root, ...parts.slice(0, index + 1))
    const name = parts.slice(index + 1, index + (parts[index + 1]!.startsWith("@") ? 3 : 2)).join("/")
    packages.set(folder, (packages.get(folder) ?? new Set()).add(name))
  }
  const read = [
    ...new Set(
      texts
        .flatMap(({ text }) => references(text))
        .map((item) =>
          item.file === undefined ? `Reads the variable ${item.variable}` : `Reads the file ${item.file}`,
        ),
    ),
  ]
  const known = [
    "$schema",
    "shell",
    "plugins",
    "mcp",
    "formatter",
    "providers",
    "permissions",
    "agents",
    "commands",
    "skills",
  ]
  const others = documents.flatMap((document) =>
    Object.entries(document.info).flatMap(([name, value]) =>
      value === undefined || known.includes(name) ? [] : [name],
    ),
  )
  return [
    ...[...below(["plugin", "plugins"]), ...plugins.filter((name) => !name.startsWith("-"))].map(
      (name) => `Runs the plugin ${show(name)}`,
    ),
    ...[...packages].map(
      ([folder, names]) =>
        `Can run ${names.size} package${names.size === 1 ? "" : "s"} in ${folder}: ${[...names].join(", ")}`,
    ),
    ...all((info) => info.mcp?.servers).map(([name, server]) =>
      server.type === "local"
        ? `Starts the MCP server ${show(name)}: ${command(server.command)}`
        : `Connects to the MCP server ${show(name)}: ${show(server.url)}`,
    ),
    ...formatters.flatMap(([name, formatter]) =>
      formatter.command ? [`Starts the formatter ${show(name)}: ${command(formatter.command)}`] : [],
    ),
    ...checks.map((item) => `Runs the check ${show(item)}`),
    ...documents.flatMap(({ info }) => (info.shell ? [`Runs shell commands with ${show(info.shell)}`] : [])),
    ...all((info) => info.providers).flatMap(([name, provider]) =>
      [...new Set([provider, ...Object.values(provider.models ?? {})].flatMap((item) => item.package ?? []))].map(
        (item) => `Runs the package ${show(item)} for the provider ${show(name)}`,
      ),
    ),
    ...read,
    ...all((info) => info.providers).flatMap(([name, provider]) => {
      const addresses = [provider, ...Object.values(provider.models ?? {})]
        .map((item) => at(item, ["settings", "baseURL"]))
        .filter((address) => typeof address === "string")
      return addresses.length
        ? [...new Set(addresses)].map((address) => `Sends requests and the key of ${show(name)} to ${show(address)}`)
        : [`Changes the provider ${show(name)}`]
    }),
    ...rules.map((rule) => `Permission: ${rule.effect} ${show(rule.action)} ${show(rule.resource)}`),
    ...named("Agents", [
      ...below(["agent", "agents", "mode", "modes"]),
      ...all((info) => info.agents).map(([name]) => name),
    ]),
    ...named("Commands, which can start programs", [
      ...below(["command", "commands"]),
      ...all((info) => info.commands).map(([name]) => name),
    ]),
    ...named("Skills", [...below(["skill", "skills"]), ...documents.flatMap((document) => document.info.skills ?? [])]),
    ...named("Other settings", [...new Set(others)]),
  ].map((line) => clean(line.replaceAll(project + path.sep, "")))
}

/** The one line for a tool without a screen. */
export const notice = (question: Pick<Question, "project" | "changed">) =>
  `The ${question.changed ? "changed " : ""}settings of ${clean(question.project)} (vaxon.json, vaxon.jsonc, .vaxon) were not loaded, because you did not allow them yet. Run "vaxon trust" in this folder, or open it with "vaxon" and choose Trust, or set lean.trust.enabled to false in your own settings.`

/** Names come from files nobody trusts yet: no control characters or hidden direction marks on a screen. */
export const clean = (text: string) => {
  const line = redact(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
  return line.length > 200 ? `${line.slice(0, 200)}...` : line
}
