export * as LeanSettings from "./settings.js"

import { isRecord } from "@vaxon/util/record"
import { applyEdits, modify } from "jsonc-parser"
import { Result, Schema, SchemaIssue, SchemaParser } from "effect"

const Dollars = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
  message: "a number of US dollars, 0 or more",
})
const Minutes = Schema.Finite.check(Schema.isGreaterThan(0)).annotate({ message: "a number of minutes above 0" })
const Seconds = Schema.Finite.check(Schema.isGreaterThan(0)).annotate({ message: "a number of seconds above 0" })
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ message: "a whole number, 0 or more" })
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

export const FEATURES = [
  "log",
  "router",
  "decision",
  "checks",
  "memory",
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
  budget: Schema.Struct({ per_task: Dollars, per_project: Dollars }),
  router: Schema.Struct({
    mode: choice(["off", "log", "fixed", "auto"]),
    strong: Schema.optionalKey(ModelName),
    allowed: Schema.optionalKey(Schema.Array(ModelName)),
    deny: Texts,
    fixed: Schema.Record(Schema.String, ModelName),
    risk_paths: Texts,
    min_chance: Schema.Struct({ with_check: Share, without_check: Share }),
    strong_after_failures: Count,
    shortlist: Count,
  }),
  decision: Schema.Struct({
    chain: Schema.Array(ModelName),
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

/** The settings of a user who set nothing: every switch is off. */
export const DEFAULTS: Settings = {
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

/** Which switches are on. A decision model is asked by the router and by the memory. */
export function enabled(settings: Settings): Readonly<Record<Feature, boolean>> {
  const router = settings.router.mode !== "off"
  return {
    log: settings.log.enabled,
    router,
    decision: router || settings.memory.enabled,
    checks: settings.checks.mode !== "off",
    memory: settings.memory.enabled,
    limits: settings.limits.enabled,
    edits: settings.edits.enabled,
    output: settings.output.enabled,
    compaction_facts: settings.compaction_facts.enabled,
    keys: settings.keys.enabled,
    agents: settings.agents.enabled,
    observability: settings.observability.enabled,
  }
}

export const anyEnabled = (settings: Settings) => Object.values(enabled(settings)).some(Boolean)

/** One settings file: who may write it decides what it may change. */
export interface Source {
  readonly scope: "user" | "project"
  /** File name for messages; missing for settings that do not come from a file. */
  readonly path?: string
  /** The raw "lean" section. */
  readonly value: unknown
  /** Providers that this file itself defines. */
  readonly providers?: readonly string[]
  /** The file is there but cannot be read, is not valid JSON, or was refused as a whole. */
  readonly broken?: boolean
}

export interface Resolved {
  readonly settings: Settings
  /** One line per refused value: file, setting and what is allowed. */
  readonly problems: readonly string[]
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
] as const

/** Merges the files from lowest to highest priority. A refused value keeps the last good settings, and never switches a protection off. */
export function resolve(sources: readonly Source[], previous?: Settings): Resolved {
  const foreign = sources.flatMap((source) => (source.scope === "project" ? (source.providers ?? []) : []))
  const layer = (start: Resolved, scope: Source["scope"], own?: Settings) =>
    sources
      .filter((source) => source.scope === scope)
      .reduce<Resolved>((current, source) => {
        const next = apply(current.settings, source, foreign, own)
        return { settings: next.settings, problems: [...current.problems, ...next.problems] }
      }, start)
  const user = layer({ settings: DEFAULTS, problems: [] }, "user")
  const merged = layer(user, "project", user.settings)
  const problems = [...merged.problems, ...incomplete(merged.settings)]
  if (problems.length && previous) return { settings: protect(previous, merged.settings), problems }
  return { settings: completed(merged.settings), problems }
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

/** Checks one new value against the files, before it is written to one of them. */
export function check(sources: readonly Source[], scope: Source["scope"], path: readonly string[], value: unknown) {
  const changed = path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), value)
  const before = resolve(sources).problems
  return resolve([...sources, { scope, value: changed }]).problems.filter((problem) => !before.includes(problem))
}

/** Writes one setting into the text of a settings file and keeps its comments; `undefined` removes it. */
export function edit(text: string, path: readonly string[], value: unknown) {
  const source = text.trim() ? text : "{}\n"
  return applyEdits(
    source,
    modify(source, ["lean", ...path], value, { formattingOptions: { tabSize: 2, insertSpaces: true } }),
  )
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
function apply(settings: Settings, source: Source, foreign: readonly string[], own?: Settings): Resolved {
  const refuse = (path: readonly PropertyKey[], reason: string) =>
    `${source.path ? `${source.path}: ` : ""}${["lean", ...path].map(String).join(".")}: ${reason}`
  const result = decode(merge(settings, source.value))
  if (Result.isFailure(result))
    return {
      settings: protect(settings, source.value),
      problems: issues(result.failure).issues.map((issue) => {
        const path = (issue.path ?? []).map((part) => (typeof part === "object" ? part.key : part))
        const kept = PROTECTION.some((item) => path.length && path.every((part, i) => part === item[i])) ? KEPT_ON : ""
        return refuse(path, describe(settings, source.value, path, issue.message) + kept)
      }),
    }
  if (!own) return { settings: result.success, problems: [] }
  const problems = [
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
    ...result.success.keep_env
      .filter((name) => !own.keep_env.includes(name))
      .map((name) => refuse(["keep_env"], `a project may not add "${name}". Allowed: names in your own settings`)),
    ...models(source.value).flatMap((item) =>
      foreign.includes(item.name.split("/")[0]!)
        ? [
            refuse(
              item.path,
              `"${item.name}" uses a provider that a project file defines. Allowed: providers you added yourself`,
            ),
          ]
        : [],
    ),
  ]
  return problems.length
    ? { settings: protect(settings, source.value), problems }
    : { settings: result.success, problems }
}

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
  ]
}

/** Switches off what cannot work, when there are no earlier settings to fall back to. */
function completed(settings: Settings): Settings {
  if (!incomplete(settings).length) return settings
  const router = settings.router.mode === "auto" && !(settings.router.strong && settings.decision.chain.length)
  return {
    ...settings,
    router: router ? { ...settings.router, mode: "off" } : settings.router,
    memory: { ...settings.memory, enabled: settings.memory.enabled && settings.log.enabled },
  }
}

/** What works but is worth telling, one line each; shown by the commands and the page. */
export const gaps = (settings: Settings): readonly string[] =>
  settings.router.mode === "auto" && new Set(settings.decision.chain.map((model) => model.split("/")[0])).size < 2
    ? [
        "lean.decision.chain: no second decision model from another provider; when the first one fails, the strong model works",
      ]
    : []

function describe(settings: Settings, value: unknown, path: readonly PropertyKey[], message: string) {
  const known = at(settings, path.slice(0, -1))
  const last = path.at(-1)
  if (last !== undefined && isRecord(known) && !(last in known) && !["strong", "allowed"].includes(String(last)))
    return `unknown setting. Allowed: ${Object.keys(known).join(", ")}`
  return `${JSON.stringify(at(value, path)) ?? "nothing"} is not allowed. Allowed: ${message}`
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
