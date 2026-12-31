import type { MODES, Recording } from "./scenarios"

/** One exact text of the unchanged engine and what stands in its place in ours. */
export interface Difference {
  readonly stock: string
  readonly ours: string
  readonly why: string
}

const PRODUCT = "product name"
const TOOLS = "name of the tool group for the product itself"
const FOLDER = "name of the product's folder"

/** The ordered renames, applied in this order to request bodies only: ids and headers that keep the old name stay. */
export const RENAMES: readonly Difference[] = [
  { stock: "running in OpenCode, a coding", ours: "running in Vaxon, a coding", why: PRODUCT },
  { stock: "for managing OpenCode itself", ours: "for managing Vaxon itself", why: PRODUCT },
  { stock: "<name>OpenCode</name>", ours: "<name>Vaxon</name>", why: PRODUCT },
  { stock: "any question about OpenCode itself", ours: "any question about Vaxon itself", why: PRODUCT },
  { stock: "including how OpenCode works", ours: "including how Vaxon works", why: PRODUCT },
  { stock: "using the OpenCode SDK", ours: "using the Vaxon SDK", why: PRODUCT },
  { stock: "contributing to the OpenCode codebase", ours: "contributing to the Vaxon codebase", why: PRODUCT },
  { stock: "use it for OpenCode agents", ours: "use it for Vaxon agents", why: PRODUCT },
  { stock: "report an opencode issue", ours: "report an vaxon issue", why: PRODUCT },
  { stock: "<id>opencode</id>", ours: "<id>vaxon</id>", why: "id of the skill about the product" },
  { stock: "OPENCODE_SESSION_ID", ours: "VAXON_SESSION_ID", why: "environment variable" },
  { stock: "\n- opencode // Tools", ours: "\n- vaxon // Tools", why: TOOLS },
  { stock: "tools.opencode.session.create(", ours: "tools.vaxon.session.create(", why: TOOLS },
  { stock: "tools.opencode.session.move(", ours: "tools.vaxon.session.move(", why: TOOLS },
  { stock: "`tools.opencode.session.move`", ours: "`tools.vaxon.session.move`", why: TOOLS },
  { stock: "tools.opencode.worktree_create(", ours: "tools.vaxon.worktree_create(", why: TOOLS },
  { stock: "tools.opencode.worktree_list(", ours: "tools.vaxon.worktree_list(", why: TOOLS },
  { stock: "tools.opencode.worktree_remove(", ours: "tools.vaxon.worktree_remove(", why: TOOLS },
  { stock: "`tools.opencode.models`", ours: "`tools.vaxon.models`", why: TOOLS },
  { stock: "<home>/.local/share/opencode/files", ours: "<home>/.local/share/vaxon/files", why: FOLDER },
  { stock: "<home>/.config/opencode/skills", ours: "<home>/.config/vaxon/skills", why: FOLDER },
  { stock: "<home>/tmp/opencode over", ours: "<home>/tmp/vaxon over", why: FOLDER },
]

const skill = (id: string, name: string, description: string) =>
  `  <skill>\n    <id>${id}</id>\n    <name>${name}</name>\n    <description>${description}</description>\n  </skill>\n`
const product = skill(
  "vaxon",
  "Vaxon",
  "Use this skill for any question about Vaxon itself, including how Vaxon works, using or configuring it, migrating from V1 to V2, troubleshooting it, developing plugins or integrations, using the Vaxon SDK, clients, server, or API, and contributing to the Vaxon codebase. Also use it for Vaxon agents, commands, skills, tools, permissions, MCP servers, providers, models, themes, keybinds, formatters, the CLI, TUI, desktop app, and web app.",
)
const report = skill(
  "report",
  "Report",
  "Use when the user wants to report a vaxon issue or bug. Collect standard diagnostics, add user-specific reproduction context, and publish the issue with GitHub CLI.",
)

/** Differences nobody accepted. It stays empty: an entry here makes the test fail, it does not excuse the difference. */
export const OPEN: readonly Difference[] = []

/** Accepted: what the renames above bring with them. An entry that matches nothing makes the test fail. */
export const CONSEQUENCES: readonly Difference[] = [
  {
    stock: "report an vaxon issue",
    ours: "report a vaxon issue",
    why: "the new name starts with a consonant, so its article is `a`",
  },
  {
    stock: product + report,
    ours: report + product,
    why: "skills are sorted by id, and the new id `vaxon` comes after `report`",
  },
]

/** The requests with their long texts in place, as nothing but JSON. */
export function requests(recording: Recording): Recording["scenarios"] {
  return JSON.parse(JSON.stringify(recording.scenarios), (_, value) =>
    typeof value === "string" && Object.hasOwn(recording.parts, value) ? recording.parts[value] : value,
  )
}

/** What our engine has to send if it differs from the unchanged one only by the lists above, and the entries that matched. */
export function expected(stock: Recording) {
  const used = new Set<Difference>()
  const change = (text: string) =>
    [...RENAMES, ...CONSEQUENCES].reduce((current, entry) => {
      if (!current.includes(entry.stock)) return current
      used.add(entry)
      return current.replaceAll(entry.stock, entry.ours)
    }, text)
  const scenarios = Object.fromEntries(
    Object.entries(requests(stock)).map(([name, list]) => [
      name,
      list.map((request) => ({
        ...request,
        body: JSON.parse(JSON.stringify(request.body), (_, value) =>
          typeof value === "string" ? change(value) : value,
        ),
      })),
    ]),
  )
  return { scenarios, used }
}

export type Reference = Record<keyof typeof MODES, Recording>
