export * as LeanAgentRules from "./rules.js"

import type { AgentFile, Rule } from "../agent-file.js"

type Effect = Rule["effect"]

/** Tools that change files share one action in the engine. */
const ACTIONS: Readonly<Record<string, string>> = { write: "edit", patch: "edit" }

/** The name a tool that writes memory would have; there is none, and no file can allow one. */
const MEMORY_WRITE = "memory_write"

// [SOT:rules:fixed] what no agent file can lift; the hook enforces it too, for paths that rules cannot compare
const FIXED: readonly Rule[] = [
  { action: "edit", resource: ".lean", effect: "deny" },
  { action: "edit", resource: ".lean/*", effect: "deny" },
  { action: "edit", resource: "*/.lean", effect: "deny" },
  { action: "edit", resource: "*/.lean/*", effect: "deny" },
  { action: MEMORY_WRITE, resource: "*", effect: "deny" },
]

const rule = (action: string, effect: Effect, resource = "*"): Rule => ({ action, resource, effect })

/** Rules in the order of the engine, last match wins; with the general rules a listed tool gets theirs, so the engine asks. */
export function permissions(file: AgentFile, general?: readonly Rule[]): readonly Rule[] {
  // Leaving the project is not a tool: it only decides whether the listed ones may.
  const tools = file.tools?.length ? [...file.tools.map(actionOf), "external_directory"] : []
  return [...(file.tools ? [CLOSED] : []), ...tools.flatMap((tool) => listed(tool, general)), ...own(file)]
}

/** The first rule of a file with a list of tools; `general` finds the start of the file's rules by it. */
const CLOSED = rule("*", "deny")
const isClosed = (item: Rule) => item.action === "*" && item.resource === "*" && item.effect === "deny"

/** What the file says itself; nothing here depends on the general rules. */
function own(file: AgentFile): readonly Rule[] {
  const has = (action: string) => names(file, action)
  return [
    ...(file.shell && has("shell") ? patterns("shell", file.shell) : []),
    ...(file.edit && has("edit") ? patterns("edit", file.edit) : []),
    ...(file.skills ? patterns("skill", { allow: file.skills }) : []),
    ...(file.agents ? patterns("subagent", { allow: file.agents }) : []),
    ...(file.memory ? [rule("memory", file.memory === "read" ? "allow" : "deny")] : []),
    ...FIXED,
  ]
}

/** The general rules narrowed to one listed tool; a plain allow where that cannot be said exactly, then the hook asks. */
function listed(tool: string, general: readonly Rule[] | undefined): readonly Rule[] {
  if (!general) return [rule(tool, "allow")]
  const found: Rule[] = [rule(tool, "ask")]
  for (const item of general) {
    const action = overlap(tool, item.action)
    if (action === undefined) return [rule(tool, "allow")]
    if (action === "") continue
    // A rule for everything replaces all before it.
    if (action === tool && item.resource === "*") found.length = 0
    found.push({ ...item, action })
  }
  return found.filter((item) => !isClosed(item))
}

/** The names both patterns match: the narrower pattern, an empty text for none, nothing when neither holds the other. */
function overlap(tool: string, action: string) {
  if (tool === action) return tool
  const open = [tool, action].filter((item) => /[*?]/.test(item))
  if (open.length === 2 && open.some((item) => item.includes("?"))) return undefined
  if (matches(action, tool)) return tool
  if (matches(tool, action)) return action
  if (open.length < 2) return ""
  const [one, other] = open.map((item) => item.slice(0, item.indexOf("*")))
  return one!.startsWith(other!) || other!.startsWith(one!) ? undefined : ""
}

const actionOf = (tool: string) => ACTIONS[tool] ?? tool

/** The more exact pattern comes later and so wins; at the same length asking does. */
function patterns(action: string, lists: NonNullable<AgentFile["shell"]>) {
  const exactness = (item: Rule) => item.resource.replace(/[*?]/g, "").length
  const rules = [
    ...(lists.allow ?? []).map((resource) => rule(action, "allow", resource)),
    ...(lists.ask ?? []).map((resource) => rule(action, "ask", resource)),
  ]
  return [rule(action, "deny"), ...rules.toSorted((a, b) => exactness(a) - exactness(b))]
}

/** Whether the file leaves the agent this tool: it has no list of tools, or the list names it. */
export const names = (file: AgentFile, tool: string) =>
  file.tools === undefined || file.tools.some((item) => matches(actionOf(item), tool))

/** Whether these rules take the action away as a whole, as the engine decides which tools to offer. */
export function closes(rules: readonly Rule[], action: string) {
  const found = rules.filter((item) => matches(item.action, action))
  const open = found.findLastIndex((item) => item.effect !== "deny")
  return found.findLastIndex((item) => item.effect === "deny" && item.resource === "*") > open
}

/** Whether a tool is allowed only because it is listed, so that the general setting still decides how. */
export function keepsGeneral(file: AgentFile, action: string) {
  if (file.tools === undefined) return false
  const own: Readonly<Record<string, unknown>> = {
    shell: file.shell,
    edit: file.edit,
    skill: file.skills,
    subagent: file.agents,
    memory: file.memory,
  }
  return !Object.hasOwn(own, action) || own[action] === undefined
}

/** Where the rules of the file start, where its own ones do, and where they end; nothing without a file. */
function block(file: AgentFile, rules: readonly Rule[]) {
  const end = rules.findLastIndex((item) => item.action === MEMORY_WRITE && item.effect === "deny") + 1
  if (end === 0) return undefined
  const middle = end - own(file).length
  return { start: file.tools ? rules.slice(0, middle).findLastIndex(isClosed) : middle, middle, end }
}

/** For each resource the last rule after those of the file decides, otherwise the last one before them; nothing without a file. */
export function general(file: AgentFile, rules: readonly Rule[], action: string, resources: readonly Resource[]) {
  const at = block(file, rules)
  if (!at) return undefined
  const around = [...rules.slice(0, at.start), ...rules.slice(at.end)]
  const effects = resources.map((names) => around[last(around, action, names)]?.effect ?? "ask")
  return effects.reduce<Effect>(stricter, "allow")
}

/** The rules of an agent and those of its session, in the order of the engine. */
export interface InForce {
  readonly agent: readonly Rule[]
  readonly session: readonly Rule[]
}

/** Like `general`, but allows what these rules ask the user for: when the engine allowed it, a saved answer did. */
export function unsettled(file: AgentFile, rules: InForce, action: string, resources: readonly Resource[]) {
  const all = [...rules.agent, ...rules.session]
  return resources
    .map((names): Effect => {
      const effect = general(file, rules.agent, action, [names]) ?? "allow"
      return effect === "ask" && all[last(all, action, names)]?.effect === "ask" ? "allow" : effect
    })
    .reduce(stricter, "allow")
}

/** Whether the file itself asks about one of these resources, which no saved answer settles. */
export function asks(file: AgentFile, rules: InForce, action: string, resources: readonly Resource[]) {
  const at = block(file, rules.agent)
  if (!at) return false
  const all = [...rules.agent, ...rules.session]
  return resources.some((names) => {
    const index = last(all, action, names)
    return index >= at.middle && index < at.end && all[index]!.effect === "ask"
  })
}

const last = (rules: readonly Rule[], action: string, names: Resource) =>
  rules.findLastIndex(
    (item) => matches(item.action, action) && names.some((name) => matches(item.resource, name, FOLDS)),
  )

/** All spellings of one resource, such as a path in the project and the same one from the root. */
export type Resource = readonly string[]

export function stricter(a: Effect, b: Effect): Effect {
  if (a === "deny" || b === "deny") return "deny"
  return a === "ask" || b === "ask" ? "ask" : "allow"
}

export const writesMemory = (action: string) => action === MEMORY_WRITE

/** Finds `.lean` in any letter case, with either slash, and in the other spellings Windows opens it by. */
export const belowLean = (path: string) =>
  path.split(/[\\/]/).some((part) => /^(?:[^:]*:)?(?:\.lean(?:[ .]*|:.*)|lean~\d+)$/i.test(part))

const FOLDS = process.platform !== "linux"

/** The wildcards of the engine's rules: `*`, `?`, and a last ` *` that may be missing. */
function matches(pattern: string, value: string, ignoreCase = process.platform === "win32") {
  const source = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]]/g, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".")
    .replace(/ \.\*$/, "( .*)?")
  return new RegExp(`^${source}$`, ignoreCase ? "si" : "s").test(value.replaceAll("\\", "/"))
}
