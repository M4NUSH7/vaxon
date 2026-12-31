export * as LeanSettings from "./settings.js"

import { isRecord } from "@vaxon/util/record"
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  type JSONPath,
  type ModificationOptions,
  modify,
  type Node,
  parse,
  type ParseError,
  parseTree,
} from "jsonc-parser"
import { Equal, Result, Schema, SchemaIssue, SchemaParser, Semaphore } from "effect"
import { redact } from "./secrets.js"

const Dollars = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
  message: "a number of US dollars, 0 or more",
})
const Minutes = Schema.Finite.check(Schema.isGreaterThan(0)).annotate({ message: "a number of minutes above 0" })
const Seconds = Schema.Finite.check(Schema.isGreaterThan(0)).annotate({ message: "a number of seconds above 0" })
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ message: "a whole number, 0 or more" })
const Some = Schema.Int.check(Schema.isGreaterThan(0)).annotate({ message: "a whole number above 0" })
const Share = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })).annotate({
  message: "a number from 0 to 1",
})
const Text = Schema.String.annotate({ message: "a text" })
const Texts = Schema.Array(Text).annotate({ message: "a list of texts" })
const Switch = Schema.Boolean.annotate({ message: "true or false" })

const choice = <const Values extends readonly [string, ...string[]]>(values: Values) =>
  Schema.Literals(values).annotate({ message: `one of: ${values.join(", ")}` })
const choices = <const Values extends readonly [string, ...string[]]>(values: Values) =>
  Schema.Array(choice(values)).annotate({ message: `a list of: ${values.join(", ")}` })

/** A model with an optional effort level, as the engine writes it in its own settings. */
export const ModelName = Schema.String.check(Schema.isPattern(/^[^/#]+\/[^#]+(?:#[^#]+)?$/u)).annotate({
  message: 'a model as "provider/model" or "provider/model#effort"',
})

/** The same, or the variable that stands for it where the settings are shown. */
const Model = Schema.String.check(
  Schema.isPattern(/^(?:[^/#]+\/[^#]+(?:#[^#]+)?|[\s\S]*\{(?:env|file):[^}]+\}[\s\S]*)$/u),
).annotate({ message: 'a model as "provider/model" or "provider/model#effort"' })

export const FEATURES = [
  "log",
  "router",
  "decision",
  "checks",
  "memory",
  "ask",
  "limits",
  "edits",
  "output",
  "compaction_facts",
  "keys",
  "agents",
  "observability",
] as const

// [SOT:schema:lean-settings] every setting of the "lean" section of vaxon.jsonc
export const Settings = Schema.Struct({
  trust: Schema.Struct({ enabled: Switch }),
  budget: Schema.Struct({ per_task: Dollars, per_project: Dollars }),
  router: Schema.Struct({
    mode: choice(["off", "log", "fixed", "auto"]),
    strong: Schema.optionalKey(Model),
    allowed: Schema.optionalKey(Schema.Array(Model)),
    deny: Texts,
    fixed: Schema.Record(Schema.String, Model),
    risk_paths: Texts,
    min_chance: Schema.Struct({ with_check: Share, without_check: Share }),
    strong_after_failures: Count,
    shortlist: Count,
  }),
  decision: Schema.Struct({
    chain: Schema.Array(Model),
    timeout_seconds: Seconds,
    last: choice(["strong"]),
    replay: Switch,
  }),
  checks: Schema.Struct({
    mode: choice(["off", "report", "return"]),
    quick: Texts,
    full: Texts,
    max_returns: Count,
    timeout_minutes: Minutes,
    warn_weakened_tests: Switch,
  }),
  memory: Schema.Struct({
    enabled: Switch,
    reach: choice(["project", "global"]),
    agent: Text,
    triggers: Schema.Struct({
      turn_end: Switch,
      every_minutes: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
        message: "a number of minutes, 0 for never",
      }),
      before_compaction: Switch,
      min_new_events: Count,
    }),
    candidates: Count,
    return_max: Count,
    /** From this weight on, a fact or a contradiction counts as likely. */
    applies_min: Share,
    /** Weights this close do not decide between two facts. */
    conflict_within: Share,
  }),
  ask: Schema.Struct({
    enabled: Switch,
    memory_hint: Switch,
    /** From this weight on, a source is searched. */
    source_min: Share,
    /** From this weight on, the lines are the answer; from `unsure` on, they are a candidate. */
    sure: Share,
    unsure: Share,
    /** From this weight on, a fact is named at the end of a message. */
    hint: Share,
    /** How many blocks of text one question may have weighed. */
    max_blocks: Some,
    /** Counts before `sure` and `unsure`, by name of the source. */
    per_source: Schema.Record(
      Schema.String,
      Schema.Struct({ sure: Schema.optionalKey(Share), unsure: Schema.optionalKey(Share) }),
    ),
  }),
  log: Schema.Struct({
    enabled: Switch,
    output: choice(["none", "excerpt", "full"]),
    keep: Schema.Union([Schema.Literal("all"), Schema.Int.check(Schema.isGreaterThan(0))]).annotate({
      message: '"all", or a whole number of days above 0',
    }),
  }),
  limits: Schema.Struct({
    enabled: Switch,
    session: Schema.Struct({ minutes: Minutes, dollars: Dollars }),
    agent: Schema.Struct({ minutes: Minutes, dollars: Dollars }),
  }),
  edits: Schema.Struct({ enabled: Switch }),
  output: Schema.Struct({ enabled: Switch, kinds: choices(["test", "build", "log"]) }),
  compaction_facts: Schema.Struct({ enabled: Switch }),
  keys: Schema.Struct({ enabled: Switch }),
  keep_env: Texts,
  agents: Schema.Struct({ enabled: Switch }),
  observability: Schema.Struct({
    enabled: Switch,
    theme: choice(["dark", "light"]),
    accent: Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/u)).annotate({ message: 'a colour as "#0a84ff"' }),
    radius: Count,
    density: choice(["comfortable", "compact"]),
    motion: Switch,
    tabs: choices(["live", "sessions", "session", "decisions", "cost", "problems", "memory", "config"]),
    cards: choices(["elapsed", "cost", "tokens", "agents", "decisions", "problems"]),
    live: Schema.Struct({
      columns: choices(["time", "agent", "kind", "action", "result", "took", "cost"]),
      show: choices([
        "user",
        "decision",
        "model",
        "tool",
        "agent",
        "approval",
        "check",
        "memory",
        "stop",
        "feature",
        "system",
      ]),
      newest: choice(["top", "bottom"]),
      timeline: Switch,
    }),
  }),
})
export type Settings = typeof Settings.Type
export type Feature = (typeof FEATURES)[number]

/** The settings of a user who set nothing: every feature is off, and a project's settings wait for a yes. */
export const DEFAULTS: Settings = {
  trust: { enabled: true },
  budget: { per_task: 0.5, per_project: 50 },
  router: {
    mode: "off",
    deny: [],
    fixed: {},
    risk_paths: [],
    min_chance: { with_check: 0.5, without_check: 0.85 },
    strong_after_failures: 2,
    shortlist: 8,
  },
  decision: { chain: [], timeout_seconds: 2, last: "strong", replay: false },
  checks: {
    mode: "off",
    quick: [],
    full: [],
    max_returns: 2,
    timeout_minutes: 10,
    warn_weakened_tests: true,
  },
  memory: {
    enabled: false,
    reach: "project",
    agent: "memory",
    triggers: { turn_end: true, every_minutes: 15, before_compaction: true, min_new_events: 5 },
    candidates: 12,
    return_max: 5,
    applies_min: 0.5,
    conflict_within: 0.15,
  },
  ask: {
    enabled: false,
    memory_hint: true,
    source_min: 0.5,
    sure: 0.8,
    unsure: 0.5,
    hint: 0.7,
    max_blocks: 400,
    per_source: {},
  },
  log: { enabled: false, output: "excerpt", keep: "all" },
  limits: { enabled: false, session: { minutes: 120, dollars: 10 }, agent: { minutes: 20, dollars: 2 } },
  edits: { enabled: false },
  output: { enabled: false, kinds: ["test", "build", "log"] },
  compaction_facts: { enabled: false },
  keys: { enabled: false },
  keep_env: [],
  agents: { enabled: false },
  observability: {
    enabled: false,
    theme: "dark",
    accent: "#0a84ff",
    radius: 12,
    density: "comfortable",
    motion: true,
    tabs: ["live", "sessions", "session", "decisions", "cost", "problems", "memory", "config"],
    cards: ["elapsed", "cost", "tokens", "agents", "decisions", "problems"],
    live: {
      columns: ["time", "agent", "kind", "action", "result", "took", "cost"],
      show: ["user", "decision", "model", "tool", "agent", "approval", "check", "memory", "stop", "feature", "system"],
      newest: "top",
      timeline: true,
    },
  },
}

/** Which switches are on. A decision model is asked by the router, by the memory and by `ask`. */
export function enabled(settings: Settings): Readonly<Record<Feature, boolean>> {
  const router = settings.router.mode !== "off"
  return {
    log: settings.log.enabled,
    router,
    decision: router || settings.memory.enabled || settings.ask.enabled,
    checks: settings.checks.mode !== "off",
    memory: settings.memory.enabled,
    ask: settings.ask.enabled,
    limits: settings.limits.enabled,
    edits: settings.edits.enabled,
    output: settings.output.enabled,
    compaction_facts: settings.compaction_facts.enabled,
    keys: settings.keys.enabled,
    agents: settings.agents.enabled,
    observability: settings.observability.enabled,
  }
}

/** From which weight on an answer of a source is sure, and from which on it is a candidate. */
export function limits(ask: Settings["ask"], source?: string) {
  const own = source !== undefined && Object.hasOwn(ask.per_source, source) ? ask.per_source[source] : undefined
  return { sure: own?.sure ?? ask.sure, unsure: own?.unsure ?? ask.unsure }
}

export const anyEnabled = (settings: Settings) => Object.values(enabled(settings)).some(Boolean)

/** A variable of a settings file, as the text of the file spells it, and what it stands for. */
export interface Hidden {
  readonly token: string
  readonly value: string
}

/** One settings file: who may write it decides what it may change. */
export interface Source {
  readonly scope: "user" | "project"
  /** File name for messages; missing for settings that do not come from a file. */
  readonly path?: string
  /** The "lean" section with its variables replaced. */
  readonly value: unknown
  /** The section as the file says it, with `{env:NAME}` and `{file:...}`; missing when that text cannot be read. */
  readonly written?: unknown
  /** `value` as it may be shown: what came from a variable is that variable again. */
  readonly shown?: unknown
  readonly hidden?: readonly Hidden[]
  /** Providers that this file itself defines. */
  readonly providers?: readonly string[]
  /** The file is there but cannot be read, is not valid JSON, or was refused as a whole. */
  readonly broken?: boolean
}

export interface Resolved {
  readonly settings: Settings
  /** The settings with their variables as written, for whoever shows them. */
  readonly shown: Settings
  /** One line per refused value: file, setting and what is allowed. */
  readonly problems: readonly string[]
  /** The newest version of each file, by its path, that was not refused. */
  readonly good: ReadonlyMap<string, Source>
}

const decode = SchemaParser.decodeUnknownResult(Settings, { errors: "all", onExcessProperty: "error" })
const issues = SchemaIssue.makeFormatterStandardSchemaV1()

/** Money limits: a project may set a lower value than the user, never a higher one. */
export const MONEY = [
  ["budget", "per_task"],
  ["budget", "per_project"],
  ["limits", "session", "dollars"],
  ["limits", "agent", "dollars"],
] as const

/** Protections: a project may not switch one off that the user switched on. */
export const PROTECTION = [
  ["keys", "enabled"],
  ["limits", "enabled"],
  ["agents", "enabled"],
] as const

/** Merges the files, lowest priority first. A refused one counts as it last was good, and keeps the protections it names. */
export function resolve(sources: readonly Source[], last: Resolved["good"] = new Map()): Resolved {
  const good = new Map<string, Source>()
  const foreign = sources.flatMap((source) => (source.scope === "project" ? (source.providers ?? []) : []))
  const layer = (start: Merged, scope: Source["scope"], own?: Settings) =>
    sources
      .filter((source) => source.scope === scope)
      .reduce<Merged>((current, source) => {
        const next = apply(current.settings, source, foreign, own)
        const before = last.get(source.path ?? "")
        const kept = next.problems.length ? before : source
        if (kept && source.path) good.set(source.path, kept)
        if (!next.problems.length)
          return { ...current, settings: next.settings, shown: merge(current.shown, showable(source)) }
        const back = before && apply(current.settings, before, foreign, own)
        // What was good can go beyond what the user's files say by now.
        const usable = back && !back.problems.length
        return {
          settings: protect(usable ? back.settings : current.settings, source.value),
          shown: usable ? merge(current.shown, showable(before)) : current.shown,
          problems: [...current.problems, ...next.problems],
        }
      }, start)
  const user = layer({ settings: DEFAULTS, shown: DEFAULTS, problems: [] }, "user")
  const merged = layer(user, "project", user.settings)
  const problems = [...merged.problems, ...incomplete(merged.settings)]
  const settings = completed(merged.settings)
  return { settings, shown: display(settings, merged.shown), problems, good }
}

/** What is wrong for whoever changes a file of this scope: a project's file never stands in the way of the user. */
export function refusals(sources: readonly Source[], scope: Source["scope"]) {
  const { problems } = resolve(sources)
  if (scope === "project") return problems
  const own = resolve(sources.filter((source) => source.scope === "user")).problems
  return problems.filter((problem) => own.includes(problem))
}

const locks = new Map<string, Semaphore.Semaphore>()

/** Held by whoever reads, changes and writes a settings file of this folder. */
export function writing(folder: string) {
  const lock = locks.get(folder) ?? Semaphore.makeUnsafe(1)
  locks.set(folder, lock)
  return lock
}

interface Merged {
  readonly settings: Settings
  readonly shown: unknown
  readonly problems: readonly string[]
}

const showable = (source: Source) => source.shown ?? source.value

/** The settings that hold a text of the user's choice; the others allow nothing that could be a secret. */
const FREE = [
  ["router", "strong"],
  ["router", "allowed"],
  ["router", "deny"],
  ["router", "fixed"],
  ["router", "risk_paths"],
  ["decision", "chain"],
  ["checks", "quick"],
  ["checks", "full"],
  ["memory", "agent"],
] as const

const display = (settings: Settings, shown: unknown): Settings =>
  FREE.reduce<Settings>(
    (current, [part, name]) => {
      const value = at(shown, [part, name])
      return value === undefined ? current : { ...current, [part]: { ...current[part], [name]: value } }
    },
    { ...settings, keep_env: (at(shown, ["keep_env"]) as Settings["keep_env"] | undefined) ?? settings.keep_env },
  )

/** What the user's own files say, as written, without the defaults and without anything of a project. */
export function own(sources: readonly Source[]): Readonly<Record<string, unknown>> {
  const value = sources
    .filter((source) => source.scope === "user")
    .reduce<unknown>((current, source) => merge(current, source.written), {})
  return isRecord(value) ? value : {}
}

/** Stands for a value that came from a variable when nobody can tell from which one. */
const SOME = "{env:?}"

/** What the text of a settings file says about its section `value` before the variables were replaced. */
export function written(text: string, value: unknown) {
  const errors: ParseError[] = []
  const root: unknown = parse(text, errors, { allowTrailingComma: true })
  const section = errors.length ? undefined : at(root, ["lean"])
  return {
    ...(section === undefined ? {} : { written: section }),
    shown: showing(value, section, text),
    hidden: texts(value)
      .filter((item) => !text.includes(JSON.stringify(item)))
      .map((item): Hidden => ({ token: SOME, value: item })),
    tokens: [...new Set((section === undefined ? text : JSON.stringify(section)).match(TOKEN) ?? [])],
  }
}

/** Puts the variables back into a section; what the text of the file does not say itself is never shown. */
function showing(value: unknown, written: unknown, text: string): unknown {
  if (Array.isArray(value)) {
    const same = Array.isArray(written) && written.length === value.length ? written : []
    return value.map((item, index) => showing(item, same[index], text))
  }
  if (isRecord(value)) {
    const from = isRecord(written) ? written : {}
    const lost = Object.keys(value).filter((name) => !Object.hasOwn(from, name))
    const spare = Object.keys(from).filter((name) => !Object.hasOwn(value, name))
    const paired = lost.length === spare.length && spare.every(hasVariable)
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => {
        const known = paired && lost.includes(name) ? spare[lost.indexOf(name)]! : name
        const said = Object.hasOwn(from, known) || text.includes(JSON.stringify(name))
        return [said ? known : SOME, showing(item, from[known], text)]
      }),
    )
  }
  if (written === value || (typeof written === "string" && hasVariable(written))) return written
  return text.includes(JSON.stringify(value)) ? value : SOME
}

/** Puts the last good section of each broken file in its place; `lost` are the user's files that have none. */
export function repair(sources: readonly Source[], last: ReadonlyMap<string, Source>) {
  const broken = sources.filter((source) => source.broken)
  const known = sources.map((source) => (source.broken && last.get(source.path ?? "")) || source)
  const lost = known.filter((source) => source.broken && source.scope === "user")
  return {
    sources: known,
    good: new Map(known.flatMap((source) => (source.path && !source.broken ? [[source.path, source] as const] : []))),
    lost,
    problems: broken.map((source) => {
      const effect = lost.includes(source)
        ? "No command, terminal, MCP server or check starts until it is repaired"
        : known.includes(source)
          ? "Its settings do not count until it is repaired"
          : "Its last good lean settings stay in force until it is repaired"
      return `${source.path}: this file cannot be read as settings. ${effect}`
    }),
  }
}

/** Checks one new value, as written, against the files before it is written to one of them. */
export function check(sources: readonly Source[], scope: Source["scope"], path: readonly string[], value: unknown) {
  const below = (inner: unknown) => path.reduceRight<unknown>((item, key) => ({ [key]: item }), inner)
  const before = refusals(sources, scope)
  const hidden = sources.flatMap((source) => source.hidden ?? [])
  const problems = (next: unknown) => {
    const replaced = next === undefined ? undefined : substituted(JSON.stringify(next), hidden)
    const changed = { scope, value: below(replaced), shown: below(value) }
    return refusals([...sources, changed], scope).filter((problem) => !before.includes(problem))
  }
  const found = problems(value)
  const kept = new Set(sources.flatMap((source) => texts(at(source.written, path)).filter(hasFile)))
  // An entry with a file that is there already was checked when the file was read.
  return found.length && kept.size ? problems(mapped(value, (text) => (kept.has(text) ? "file/file" : text))) : found
}

/** The change would write the value of a variable into the file. The message names the setting, never the value. */
export class VariableError extends Error {}

const refusal = (path: readonly string[], hidden: readonly Hidden[]) => {
  const shown = path.map((part) => (hidden.some((item) => holds(part, item.value)) ? SOME : part))
  return `${["lean", ...shown].join(".")}: this setting uses a variable, and the change would write its value into the file. Change it in the file itself`
}

/** Why a list or record may not be changed: a file sets it, and nobody can tell what is a variable there. */
export const unreadable = (
  sources: readonly Source[],
  scope: Source["scope"],
  path: readonly string[],
  value: unknown,
): readonly string[] =>
  typeof value === "object" &&
  sources.some(
    (source) => source.scope === scope && source.written === undefined && at(source.value, path) !== undefined,
  )
    ? [
        refusal(
          path,
          sources.flatMap((source) => source.hidden ?? []),
        ),
      ]
    : []

const LAYOUT: ModificationOptions = { formattingOptions: { tabSize: 2, insertSpaces: true } }

/** Writes one setting into the text of a file, `undefined` removes it. No value of `hidden`, of all files, gets in. */
export function edit(text: string, path: readonly string[], value: unknown, hidden: readonly Hidden[] = []) {
  const source = text.trim() ? text : "{}\n"
  const full = ["lean", ...path]
  const node = find(source, full)
  if (value === undefined) return node ? remove(source, node.parent!) : source
  const secrets = [
    ...hidden,
    ...[...source.matchAll(VARIABLE)].map(([token, name]) => ({ token, value: variable(name!) })),
  ]
  const refuse = () => new VariableError(refusal(path, secrets))
  const errors: ParseError[] = []
  const old = at(parse(source, errors, { allowTrailingComma: true }), full)
  if (errors.length && hasVariable(source) && typeof value === "object") throw refuse()
  const wanted = asWritten(value, old, at(substituted(source), full))
  if (wanted === undefined || losesFile(old, wanted)) throw refuse()
  const exact = (result: string) => {
    if (Equal.equals(at(parse(result, [], { allowTrailingComma: true }), full), wanted)) return true
    return Equal.equals(at(substituted(result), full), substituted(JSON.stringify(wanted)))
  }
  const changed = change(source, full, old, wanted, LAYOUT)
  const single = changed !== undefined && exact(changed)
  if (!single && node && hasVariable(source.slice(node.offset, end(node)))) throw refuse()
  const next = single ? changed : applyEdits(source, modify(source, full, wanted, LAYOUT))
  if (secrets.some((item) => holds(next, item.value, source))) throw refuse()
  return next
}

const find = (text: string, path: JSONPath) => {
  const root = parseTree(text, [], { allowTrailingComma: true })
  return root && findNodeAtLocation(root, path)
}

// The page reads the types of this file too, and a browser has no types for this.
declare const process: { readonly env: Readonly<Record<string, string | undefined>> }

const VARIABLE = /\{env:([^}]+)\}/g
const FILE = /\{file:(?:\{env:[^}]+\}|[^}])+\}/g
/** Both, by the engine's own rule. */
const TOKEN = new RegExp(`${FILE.source}|${VARIABLE.source}`, "g")
const variable = (name: string) => process.env[name] || ""
const hasVariable = (text: string) => text.search(TOKEN) >= 0
const hasFile = (text: string) => text.search(FILE) >= 0
const end = (node: Node) => node.offset + node.length
const escaped = (text: string) => JSON.stringify(text).slice(1, -1)

/** Whether a text holds a value, or one line of it, that `before` did not. A short one can be there by chance. */
const holds = (text: string, value: string, before = "") => {
  const has = (from: string, item: string) => from.includes(item) || from.includes(escaped(item))
  return [value, ...value.split("\n").map((line) => line.trim())].some(
    (item) => item.length >= 8 && has(text, item) && !has(before, item),
  )
}

/** What a text of settings says once its variables are replaced, by the engine's own rule: escaped only if it must be. */
function substituted(text: string, files: readonly Hidden[] = []): unknown {
  const known = new Map(files.map((item) => [item.token, item.value]))
  const read = (write: (value: string) => string, errors: ParseError[] = []): unknown =>
    parse(
      text.replace(TOKEN, (token: string, name?: string) => {
        if (name !== undefined) return write(variable(name))
        const content = known.get(token)
        return content === undefined
          ? token.replace(VARIABLE, (_, name: string) => write(variable(name)))
          : escaped(content)
      }),
      errors,
      { allowTrailingComma: true },
    )
  const errors: ParseError[] = []
  const value = read((item) => item, errors)
  return errors.length ? read(escaped) : value
}

/** Every text in a value, the names of its records included. */
const texts = (value: unknown): readonly string[] => {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(texts)
  return isRecord(value) ? Object.entries(value).flatMap(([name, item]) => [name, ...texts(item)]) : []
}

/** Changes every text in a value; `place` tells one from another. */
function mapped(value: unknown, to: (text: string, place: string) => string, place = ""): unknown {
  if (typeof value === "string") return to(value, place)
  if (Array.isArray(value)) return value.map((item, index) => mapped(item, to, `${place}/${index}`))
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [to(name, `${place}/${name}/`), mapped(item, to, `${place}/${name}`)]),
  )
}

interface Pair {
  readonly place: string
  readonly written: string
  readonly value: string
}

/** The texts with a variable beside what they stand for; `undefined` when a value changed the shape of the section. */
function paired(written: unknown, value: unknown, place = ""): readonly Pair[] | undefined {
  if (typeof written === "string" && typeof value === "string")
    return written !== value && hasVariable(written) ? [{ place, written, value }] : []
  const all = (parts: readonly (readonly Pair[] | undefined)[]) =>
    parts.every((part) => part !== undefined) ? parts.flat() : undefined
  if (Array.isArray(written) && Array.isArray(value))
    return written.length === value.length
      ? all(written.map((item, index) => paired(item, value[index], `${place}/${index}`)))
      : undefined
  if (!isRecord(written) || !isRecord(value)) return Equal.equals(written, value) ? [] : undefined
  const names = Object.keys(value)
  const entries = Object.entries(written)
  if (names.length !== entries.length) return
  return all(
    entries.flatMap(([name, item], index) => {
      const now = names[index]!
      return [paired(name, now, `${place}/${now}/`), paired(item, value[now], `${place}/${now}`)]
    }),
  )
}

/** The wanted value with its variables, also when it comes from a client that knows only what they stand for. */
function asWritten(wanted: unknown, old: unknown, current: unknown): unknown {
  const said = new Set(texts(old))
  const sent = new Set(texts(wanted))
  const pairs = paired(old, current)
  if (!pairs) return texts(current).some((text) => !said.has(text) && sent.has(text)) ? undefined : wanted
  // Whoever sends the variable itself knows it, and means every other text as it is.
  const left = pairs.filter((pair) => !sent.has(pair.written))
  const used = new Set<Pair>()
  return mapped(wanted, (text, place) => {
    const same = left.filter((pair) => pair.value === text)
    const here = same.find((pair) => pair.place === place)
    if (!here && said.has(text)) return text
    const pair = here ?? same.find((item) => !used.has(item)) ?? same[0]
    if (pair) used.add(pair)
    return pair?.written ?? text
  })
}

/** Whether a `{file:...}` of the old value is gone although not only entries were removed: its content may be there now. */
function losesFile(old: unknown, wanted: unknown) {
  const without = (from: readonly string[], others: readonly string[]) => {
    const rest = [...others]
    return from.filter((text) => {
      const index = rest.indexOf(text)
      if (index >= 0) rest.splice(index, 1)
      return index < 0
    })
  }
  const fresh = without(texts(wanted), texts(old))
  const files = (list: readonly string[]) => list.flatMap((text) => text.match(FILE) ?? [])
  const gone = files(without(texts(old), texts(wanted)))
  return without(gone, files(fresh)).length > 0 && (fresh.length > 0 || !Equal.equals(typeof old, typeof wanted))
}

/** Changes only what differs; `undefined` if it cannot. */
function change(
  text: string,
  path: JSONPath,
  old: unknown,
  wanted: unknown,
  layout: ModificationOptions = {},
): string | undefined {
  const node = find(text, path)
  if (node && Equal.equals(old, wanted)) return text
  if (node?.children && text.slice(node.offset + 1, end(node) - 1).trim()) {
    if (node.type === "array" && Array.isArray(old) && Array.isArray(wanted))
      return changeList(text, path, node.children, old, wanted)
    if (node.type === "object" && isRecord(old) && isRecord(wanted))
      return changeRecord(text, path, node.children, old, wanted)
  }
  const next = typeof old === "string" && typeof wanted === "string" ? restored(old, wanted) : wanted
  return applyEdits(text, modify(text, path, next, layout))
}

/** Walks the longest common part from the end to the start, so that the places before a change stay valid. */
function changeList(
  text: string,
  path: JSONPath,
  children: readonly Node[],
  old: readonly unknown[],
  wanted: readonly unknown[],
) {
  if (children.length !== old.length) return
  const common = [wanted.map(() => 0).concat(0)]
  for (const [i, before] of old.entries()) {
    const row = [0]
    for (const [j, after] of wanted.entries())
      row.push(Equal.equals(before, after) ? common[i]![j]! + 1 : Math.max(common[i]![j + 1]!, row[j]!))
    common.push(row)
  }
  let current: string | undefined = text
  let i = old.length
  let j = wanted.length
  while (current !== undefined && (i || j)) {
    const most = common[i]![j]
    if (i && j && (Equal.equals(old[i - 1], wanted[j - 1]) || common[i - 1]![j - 1] === most)) {
      i--
      j--
      current = change(current, [...path, i], old[i], wanted[j])
    } else if (i && common[i - 1]![j] === most) current = remove(current, find(current, [...path, --i])!)
    else current = insert(current, find(current, path)!, i, JSON.stringify(wanted[--j]))
  }
  return current
}

function changeRecord(
  text: string,
  path: JSONPath,
  children: readonly Node[],
  old: Readonly<Record<string, unknown>>,
  wanted: Readonly<Record<string, unknown>>,
) {
  const names = children.map((child) => String(child.children![0]!.value))
  // A name that is there twice has no single place to change.
  if (!Equal.equals(names.toSorted(), Object.keys(old).toSorted())) return
  const added = Object.keys(wanted)
    .filter((name) => !names.includes(name))
    .reduce((current, name) => {
      const parent = find(current, path)!
      const entry = `${JSON.stringify(name)}: ${JSON.stringify(wanted[name])}`
      return insert(current, parent, parent.children!.length, entry)
    }, text)
  return names.reduce<string | undefined>((current, name) => {
    if (current === undefined) return
    if (Object.hasOwn(wanted, name)) return change(current, [...path, name], old[name], wanted[name])
    return remove(current, find(current, [...path, name])!.parent!)
  }, added)
}

/** Puts the variables of a text back into the changed text, the longest value first; one that has some stays as it is. */
const restored = (written: string, wanted: string) =>
  hasVariable(wanted)
    ? wanted
    : [...written.matchAll(VARIABLE)]
        .map(([token, name]) => ({ token, value: variable(name!) }))
        .filter((item) => item.value.length >= 8)
        .toSorted((a, b) => b.value.length - a.value.length)
        .reduce((current, item) => current.replaceAll(item.value, () => item.token), wanted)

/** The spaces before a place that is the first on its line. */
function margin(text: string, offset: number) {
  const line = text.slice(0, offset).split("\n").at(-1)!
  return line.trim() ? undefined : line
}

/** Where the comma after a place is, past spaces and comments. */
function comma(text: string, offset: number) {
  const scanner = createScanner(text, true)
  scanner.setPosition(offset)
  scanner.scan()
  return text[scanner.getTokenOffset()] === "," ? scanner.getTokenOffset() : undefined
}

/** Takes out one entry of a list or record with its comma, and its line when nothing else is on it. */
function remove(text: string, entry: Node) {
  const siblings = entry.parent!.children!
  const index = siblings.indexOf(entry)
  const previous = siblings[index - 1]
  const after = comma(text, end(entry))
  const beside = after !== undefined && !text.slice(end(entry), after).trim()
  const stop = beside ? after + 1 : end(entry)
  const spare = beside ? undefined : (after ?? (previous && comma(text, end(previous))))
  const right = stop + /^[ \t]*/.exec(text.slice(stop))![0].length
  const left = text.slice(0, entry.offset).replace(/[ \t]+$/, "").length
  const line = /^(?:\r?\n|$)/.exec(text.slice(right))
  const first = margin(text, entry.offset) !== undefined
  const [from, to] =
    first && line
      ? [left, right + line[0].length]
      : first || (siblings[index + 1] && !line)
        ? [entry.offset, right]
        : [left, stop]
  return applyEdits(text, [
    { offset: from, length: to - from, content: "" },
    ...(spare === undefined ? [] : [{ offset: spare, length: 1, content: "" }]),
  ])
}

/** Puts one entry into a list or record that is not blank, on a line of its own when its neighbours have theirs. */
function insert(text: string, parent: Node, index: number, entry: string) {
  const previous = parent.children![index - 1]
  const next = parent.children![index]
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  const after = previous && comma(text, end(previous))
  const start = after !== undefined ? after + 1 : previous ? end(previous) : parent.offset + 1
  const near = next ?? previous
  const own = near && margin(text, near.offset)
  // Comments that end the line belong to what is before them; without entries, all of them do.
  const comments = near ? /^(?:[ \t]*(?:\/\/[^\r\n]*|\/\*[\s\S]*?\*\/))*/ : /^[\s\S]*\S(?=\s*$)/
  const trail =
    next && own === undefined ? "" : (comments.exec(text.slice(start, next?.offset ?? end(parent) - 1))?.[0] ?? "")
  const place = start + trail.length
  const lines = own !== undefined || /\/\/[^\n]*$/.test(trail)
  const separator = next || after !== undefined ? "," : ""
  const indent = own ?? `${/^[ \t]*/.exec(text.slice(0, parent.offset).split("\n").at(-1)!)![0]}  `
  if (!lines && !previous && next) return `${text.slice(0, next.offset)}${entry}, ${text.slice(next.offset)}`
  return applyEdits(text, [
    ...(previous && after === undefined ? [{ offset: start, length: 0, content: "," }] : []),
    { offset: place, length: 0, content: `${lines ? eol + indent : " "}${entry}${separator}` },
  ])
}

/** Only a missing switch or `false` means off: a mistake such as "true" as a text must not leave a protection off. */
const asked = (value: unknown, [name, key]: (typeof PROTECTION)[number]) => {
  const part = at(value, [name])
  const flag = typeof part === "object" && part !== null ? at(part, [key]) : part
  return flag !== undefined && flag !== false
}

const KEPT_ON = ". Until this is corrected it counts as true, because it protects you"

/** A refused file still switches on the protections it names. */
const protect = (settings: Settings, value: unknown): Settings => ({
  ...settings,
  ...Object.fromEntries(
    PROTECTION.filter((path) => asked(value, path)).map(([name]) => [name, { ...settings[name], enabled: true }]),
  ),
})

/** `own` is what the user's files say; it is there only for a project file, which may not go beyond it. */
function apply(
  settings: Settings,
  source: Source,
  foreign: readonly string[],
  own?: Settings,
): Pick<Resolved, "settings" | "problems"> {
  const shown = showable(source)
  const refuse = (path: readonly PropertyKey[], reason: string) =>
    `${source.path ? `${source.path}: ` : ""}${redact(`${["lean", ...path].map(String).join(".")}: ${reason}`)}`
  const result = decode(merge(settings, source.value))
  if (Result.isFailure(result))
    return {
      settings,
      problems: issues(result.failure).issues.map((issue) => {
        const path = (issue.path ?? []).map((part) => (typeof part === "object" ? part.key : part))
        const kept = PROTECTION.some((item) => path.length && path.every((part, i) => part === item[i])) ? KEPT_ON : ""
        const told = named(source.value, shown, path)
        return refuse(told, describe(settings, path, at(shown, told), issue.message) + kept)
      }),
    }
  const mixed = crossed(result.success.ask).map(({ path, reason }) => refuse(path, reason))
  if (mixed.length) return { settings: protect(settings, source.value), problems: mixed }
  if (!own) return { settings: result.success, problems: [] }
  const problems = [
    ...(at(source.value, ["trust"]) === undefined
      ? []
      : [refuse(["trust"], "a project may not decide whether it is trusted. Allowed: only in your own settings")]),
    ...MONEY.flatMap((path) => {
      const limit = Number(at(own, path))
      return Number(at(result.success, path)) > limit
        ? [refuse(path, `a project may only lower this limit. Allowed: 0 to ${limit}`)]
        : []
    }),
    ...PROTECTION.flatMap((path) =>
      at(own, path) === true && at(result.success, path) === false
        ? [refuse(path, "a project may not switch off a protection of your own settings. Allowed: true")]
        : [],
    ),
    ...(own.router.deny.every((name) => result.success.router.deny.includes(name))
      ? []
      : [refuse(["router", "deny"], "a project may only add to this list. Allowed: all of your own entries and more")]),
    ...(result.success.router.allowed?.every((name) => own.router.allowed?.includes(name) ?? true) === false
      ? [refuse(["router", "allowed"], "a project may only shorten this list. Allowed: entries of your own list")]
      : []),
    ...result.success.keep_env.flatMap((name, index) =>
      own.keep_env.includes(name)
        ? []
        : [
            refuse(
              ["keep_env"],
              `a project may not add "${at(shown, ["keep_env", index])}". Allowed: names in your own settings`,
            ),
          ],
    ),
    ...models(source.value).flatMap((item) => {
      const told = named(source.value, shown, item.path)
      return foreign.includes(item.name.split("/")[0]!)
        ? [
            refuse(
              told,
              `"${at(shown, told)}" uses a provider that a project file defines. Allowed: providers you added yourself`,
            ),
          ]
        : []
    }),
  ]
  return { settings: problems.length ? settings : result.success, problems }
}

/** Limits of `ask` in the wrong order. A source is named only when the general limits are in order. */
function crossed(ask: Settings["ask"]) {
  const wrong = (path: readonly string[], source?: string) => {
    const { sure, unsure } = limits(ask, source)
    const reason = `${unsure} is above ${["lean", ...path, "sure"].join(".")}, which is ${sure}. Allowed: at most as high as sure`
    return unsure > sure ? [{ path: [...path, "unsure"], reason }] : []
  }
  const general = wrong(["ask"])
  return general.length
    ? general
    : Object.keys(ask.per_source).flatMap((source) => wrong(["ask", "per_source", source], source))
}

/** Whether there is a model to ask; the strong one answers when the chain is empty. */
const decides = (settings: Settings) => settings.decision.chain.length > 0 || settings.router.strong !== undefined

/** Settings that need another one. */
function incomplete(settings: Settings): string[] {
  const auto = settings.router.mode === "auto"
  return [
    ...(auto && !settings.router.strong
      ? ['lean.router.strong: "auto" needs a strong model, as "provider/model#effort"']
      : []),
    ...(auto && !settings.decision.chain.length
      ? ['lean.decision.chain: "auto" needs at least one decision model, as "provider/model"']
      : []),
    ...(settings.memory.enabled && !settings.log.enabled
      ? ["lean.memory.enabled: the memory reads the log. Allowed: false, or true with lean.log.enabled true"]
      : []),
    ...(settings.memory.enabled && !decides(settings)
      ? [
          "lean.memory.enabled: the memory needs a decision model. Allowed: false, or true with at least one model in lean.decision.chain or a strong model in lean.router.strong",
        ]
      : []),
  ]
}

/** Switches off what cannot work. */
function completed(settings: Settings): Settings {
  if (!incomplete(settings).length) return settings
  const router = settings.router.mode === "auto" && !(settings.router.strong && settings.decision.chain.length)
  return {
    ...settings,
    router: router ? { ...settings.router, mode: "off" } : settings.router,
    memory: { ...settings.memory, enabled: settings.memory.enabled && settings.log.enabled && decides(settings) },
  }
}

/** What works but is worth telling, one line each; shown by the commands and the page. */
export const gaps = (settings: Settings): readonly string[] =>
  settings.router.mode === "auto" && new Set(settings.decision.chain.map((model) => model.split("/")[0])).size < 2
    ? [
        "lean.decision.chain: no second decision model from another provider; when the first one fails, the strong model works",
      ]
    : []

/** The path of a value in the section as it may be shown: a name can come from a variable too. */
function named(value: unknown, shown: unknown, path: readonly PropertyKey[]): readonly PropertyKey[] {
  const [key, ...rest] = path
  if (key === undefined) return []
  const index = isRecord(value) ? Object.keys(value).indexOf(String(key)) : -1
  const name = index < 0 ? key : (Object.keys(Object(shown))[index] ?? SOME)
  return [name, ...named(at(value, [key]), at(shown, [name]), rest)]
}

/** The path of a value of one file, with its names as the file writes them. */
export const shownPath = (source: Source, path: readonly string[]) =>
  named(source.value, showable(source), path).map(String)

function describe(settings: Settings, path: readonly PropertyKey[], shown: unknown, message: string) {
  const known = at(settings, path.slice(0, -1))
  const last = path.at(-1)
  if (last !== undefined && isRecord(known) && !(last in known) && !["strong", "allowed"].includes(String(last)))
    return `unknown setting. Allowed: ${Object.keys(known).join(", ")}`
  // Whatever is in the wrong place can be a key, and nobody needs all of an object to find it.
  const told = Array.isArray(shown) ? "a list" : isRecord(shown) ? "an object" : (JSON.stringify(shown) ?? "nothing")
  return `${told} is not allowed. Allowed: ${message}`
}

function models(value: unknown) {
  const read = (path: readonly string[]) =>
    Object.entries(Object(at(value, path)) as Record<string, unknown>).flatMap(([key, name]) =>
      typeof name === "string" ? [{ path: [...path, key], name }] : [],
    )
  const strong = at(value, ["router", "strong"])
  return [
    ...(typeof strong === "string" ? [{ path: ["router", "strong"], name: strong }] : []),
    ...read(["router", "allowed"]),
    ...read(["router", "fixed"]),
    ...read(["decision", "chain"]),
  ]
}

function merge(base: unknown, value: unknown): unknown {
  if (value === undefined) return base
  if (!isRecord(base) || !isRecord(value)) return value
  return Object.fromEntries(
    [...new Set([...Object.keys(base), ...Object.keys(value)])].map((key) => [key, merge(base[key], value[key])]),
  )
}

/** The value below a path, whatever the text of a file holds there. */
export const at = (value: unknown, path: readonly PropertyKey[]) =>
  path.reduce<unknown>(
    (current, key) =>
      typeof current === "object" && current !== null ? (current as Record<PropertyKey, unknown>)[key] : undefined,
    value,
  )
