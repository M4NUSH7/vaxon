export * as LeanRows from "./rows.js"

import { TaskKind } from "../lines.js"
import { DEFAULTS } from "../settings.js"
import type { SettingRow } from "../tui.js"
import { LeanEdit, type Edit } from "./edit.js"

/** A row of /settings that the dialogs of the commands show too. */
export interface Row extends Omit<SettingRow, "open"> {
  readonly edit: Edit
  /** Enter opens the dialog of this row in /settings; without it, enter goes to the next value. */
  readonly dialog: boolean
}

interface Named {
  readonly title: string
  readonly path: readonly string[]
  readonly description: string
  readonly keywords?: readonly string[]
}

const several = (row: Named, known: readonly string[]): Row => ({
  ...row,
  format: count,
  dialog: true,
  edit: LeanEdit.several(row.title, row.path, known),
})

const count = (value: unknown) => {
  const length = Array.isArray(value) ? value.length : Object.keys(Object(value)).length
  return length ? String(length) : "none"
}

const choice = (row: Named, values: readonly unknown[], labels: readonly string[] = values.map(String)): Row => ({
  ...row,
  values,
  labels,
  dialog: false,
  edit: LeanEdit.choice(
    row.title,
    row.path,
    values.map((value, index) => ({ value, title: labels[index] ?? String(value) })),
  ),
})

const toggle = (row: Named) => choice(row, [false, true], ["off", "on"])

/** `step` is for the arrow keys; only steps without rounding errors, because the sum is written to the file. */
const number = (
  row: Named,
  allowed: string,
  format: (value: unknown) => string = String,
  step?: { readonly step: number; readonly min: number; readonly max: number },
): Row => ({
  ...row,
  ...step,
  format,
  dialog: true,
  edit: LeanEdit.typed(row.title, row.path, `${row.description}. Allowed: ${allowed}`, LeanEdit.number),
})

const whole = (row: Named) =>
  number(row, "a whole number, 0 or more", String, { step: 1, min: 0, max: Number.MAX_SAFE_INTEGER })
const dollars = (row: Named) => number(row, "a number of US dollars, 0 or more", money)
const minutes = (row: Named) =>
  number(row, "a number of minutes above 0", (value) => `${value} min`, { step: 1, min: 1, max: 100_000 })
const percent = (value: unknown) => `${Math.round(Number(value) * 100)}%`
const chance = (row: Named) => number(row, "a number from 0 to 1", percent)

const text = (row: Named): Row => ({
  ...row,
  format: String,
  dialog: true,
  edit: LeanEdit.typed(row.title, row.path, row.description, (value) => value),
})
const texts = (row: Named): Row => ({
  ...row,
  format: count,
  dialog: true,
  edit: LeanEdit.texts(row.title, row.path),
})

export const money = (value: unknown) => `$${Number(value).toFixed(2)}`

/** One line for each source with limits of its own. */
const bySource = (value: unknown) =>
  Object.entries(Object(value) as Record<string, Record<string, unknown>>).map(
    ([source, own]) =>
      `${source}: ${Object.entries(own)
        .map(([name, limit]) => `${name} ${percent(limit)}`)
        .join(", ")}`,
  )

const look = DEFAULTS.observability

/** Every setting of the lean section, in the order of the commands they belong to. */
export const ROWS: readonly Row[] = [
  choice(
    {
      title: "Router mode",
      path: ["router", "mode"],
      description: "Whether a model is chosen for each task",
      keywords: ["route", "model"],
    },
    ["off", "log", "fixed", "auto"],
    ["off", "only log", "fixed", "auto"],
  ),
  {
    title: "Strong model",
    path: ["router", "strong"],
    description: "Model for risky tasks and for tasks that failed elsewhere",
    format: (value) => (typeof value === "string" ? value : "not set"),
    dialog: true,
    edit: LeanEdit.model("Strong model", ["router", "strong"]),
  },
  {
    title: "Decision models",
    path: ["decision", "chain"],
    description: "Models that are asked for a choice, the first one first",
    keywords: ["chain"],
    format: count,
    dialog: true,
    edit: LeanEdit.models("Decision models", ["decision", "chain"]),
  },
  {
    title: "Allowed models",
    path: ["router", "allowed"],
    description: "The only models the router may choose",
    format: (value) => (value === undefined ? "all connected" : count(value)),
    dialog: true,
    edit: LeanEdit.models("Allowed models", ["router", "allowed"], true),
  },
  texts({
    title: "Models never used",
    path: ["router", "deny"],
    description: "Providers or models the router never chooses",
    keywords: ["deny"],
  }),
  {
    title: "Fixed choices",
    path: ["router", "fixed"],
    description: "One model for each kind of task",
    format: count,
    dialog: true,
    edit: LeanEdit.modelByName("Fixed choices", ["router", "fixed"], TaskKind.literals),
  },
  texts({
    title: "Risk paths",
    path: ["router", "risk_paths"],
    description: "Files whose tasks always go to the strong model",
  }),
  chance({
    title: "Lowest chance with a check",
    path: ["router", "min_chance", "with_check"],
    description: "Lowest accepted chance of a model when the project has a check",
  }),
  chance({
    title: "Lowest chance without a check",
    path: ["router", "min_chance", "without_check"],
    description: "Lowest accepted chance of a model when nothing checks the result",
  }),
  whole({
    title: "Failures before strong model",
    path: ["router", "strong_after_failures"],
    description: "Failed checks before the strong model takes over",
  }),
  whole({
    title: "Models compared",
    path: ["router", "shortlist"],
    description: "How many models a decision compares at most",
    keywords: ["shortlist"],
  }),
  dollars({
    title: "Budget per task",
    path: ["budget", "per_task"],
    description: "Real money one task may cost",
    keywords: ["cost", "dollars"],
  }),
  dollars({
    title: "Budget per project",
    path: ["budget", "per_project"],
    description: "Real money this project may cost",
    keywords: ["cost", "dollars"],
  }),
  number(
    {
      title: "Decision time limit",
      path: ["decision", "timeout_seconds"],
      description: "How long each decision model may take",
    },
    "a number of seconds above 0",
    (value) => `${value} s`,
    { step: 1, min: 1, max: 600 },
  ),
  toggle({
    title: "Repeat stored decisions",
    path: ["decision", "replay"],
    description: "Whether the same question gets its stored answer",
    keywords: ["replay", "benchmark"],
  }),
  choice(
    {
      title: "Checks",
      path: ["checks", "mode"],
      description: "Whether the project's checks run after a task",
      keywords: ["receipt", "tests"],
    },
    ["off", "report", "return"],
    ["off", "only report", "send failures back"],
  ),
  texts({ title: "Quick checks", path: ["checks", "quick"], description: "Commands that run first" }),
  texts({ title: "Full checks", path: ["checks", "full"], description: "Commands that run when the quick ones pass" }),
  whole({
    title: "Times sent back",
    path: ["checks", "max_returns"],
    description: "How often a failure goes back to the agent",
  }),
  minutes({ title: "Check time limit", path: ["checks", "timeout_minutes"], description: "How long a check may take" }),
  toggle({
    title: "Warn of weakened tests",
    path: ["checks", "warn_weakened_tests"],
    description: "Whether removed or weakened tests are named",
  }),
  toggle({
    title: "Memory",
    path: ["memory", "enabled"],
    description: "Whether facts of this project are kept; needs the activity log",
  }),
  choice(
    { title: "Memory reach", path: ["memory", "reach"], description: "Which facts an agent finds" },
    ["project", "global"],
    ["this project", "all projects"],
  ),
  text({
    title: "Memory writer",
    path: ["memory", "agent"],
    description: "Name of the agent that writes facts; its file names the model",
  }),
  toggle({
    title: "Memory at turn end",
    path: ["memory", "triggers", "turn_end"],
    description: "Whether the writer runs when a turn ends",
  }),
  number(
    {
      title: "Memory every",
      path: ["memory", "triggers", "every_minutes"],
      description: "Minutes between two runs of the writer",
    },
    "a number of minutes, 0 for never",
    (value) => (value === 0 ? "never" : `${value} min`),
    { step: 1, min: 0, max: 100_000 },
  ),
  toggle({
    title: "Memory before compaction",
    path: ["memory", "triggers", "before_compaction"],
    description: "Whether the writer runs before a conversation is summarized",
  }),
  whole({
    title: "New log lines for the memory",
    path: ["memory", "triggers", "min_new_events"],
    description: "The writer waits for this many new lines",
  }),
  whole({ title: "Facts compared", path: ["memory", "candidates"], description: "How many facts a search looks at" }),
  whole({
    title: "Facts returned",
    path: ["memory", "return_max"],
    description: "How many facts an agent gets at most",
  }),
  chance({
    title: "Lowest chance that a fact applies",
    path: ["memory", "applies_min"],
    description: "Lowest chance at which a fact or a contradiction counts as likely",
  }),
  chance({
    title: "Chances too close to decide",
    path: ["memory", "conflict_within"],
    description: "Chances this close do not decide between two facts",
    keywords: ["memory", "conflict"],
  }),
  toggle({
    title: "Ask tool",
    path: ["ask", "enabled"],
    description: "Whether agents can ask one question and get the exact lines",
    keywords: ["question", "search"],
  }),
  toggle({
    title: "Memory hint",
    path: ["ask", "memory_hint"],
    description: "Whether a message names the stored facts that fit it; needs the ask tool and the memory",
    keywords: ["ask"],
  }),
  chance({
    title: "Lowest chance for the hint",
    path: ["ask", "hint"],
    description: "Lowest chance at which a fact is named at the end of a message",
    keywords: ["ask"],
  }),
  chance({
    title: "Lowest chance to search a source",
    path: ["ask", "source_min"],
    description: "Lowest chance at which the ask tool searches a source",
    keywords: ["ask"],
  }),
  chance({
    title: "Lowest chance of a sure answer",
    path: ["ask", "sure"],
    description: "Lowest chance at which the lines found are the answer",
    keywords: ["ask"],
  }),
  chance({
    title: "Lowest chance of a possible answer",
    path: ["ask", "unsure"],
    description: "Lowest chance at which the lines found may be the answer; not above that of a sure answer",
    keywords: ["ask", "unsure"],
  }),
  number(
    {
      title: "Blocks weighed",
      path: ["ask", "max_blocks"],
      description: "How many blocks of text one question may have weighed",
      keywords: ["ask"],
    },
    "a whole number above 0",
    String,
    { step: 1, min: 1, max: Number.MAX_SAFE_INTEGER },
  ),
  {
    title: "Limits of single sources",
    path: ["ask", "per_source"],
    description: "Sources with limits of their own; changed in the settings file",
    keywords: ["ask"],
    format: count,
    dialog: true,
    edit: LeanEdit.shown("Limits of single sources", ["ask", "per_source"], bySource),
  },
  toggle({
    title: "Activity log",
    path: ["log", "enabled"],
    description: "Whether every action of a session is written to a file of the project",
    keywords: ["observability"],
  }),
  choice(
    { title: "Output in the log", path: ["log", "output"], description: "How much output of tools the log keeps" },
    ["none", "excerpt", "full"],
  ),
  {
    ...text({
      title: "Keep the log",
      path: ["log", "keep"],
      description: 'How long log files stay: "all", or a number of days',
    }),
    format: (value) => (value === "all" ? "all" : `${value} days`),
    edit: LeanEdit.typed(
      "Keep the log",
      ["log", "keep"],
      'How long log files stay: "all", or a number of days',
      LeanEdit.number,
    ),
  },
  toggle({
    title: "Limits",
    path: ["limits", "enabled"],
    description: "Whether a session and an agent stop at a limit of time and money",
  }),
  minutes({ title: "Session time limit", path: ["limits", "session", "minutes"], description: "Time for one session" }),
  dollars({
    title: "Session money limit",
    path: ["limits", "session", "dollars"],
    description: "Real money for one session",
  }),
  minutes({ title: "Agent time limit", path: ["limits", "agent", "minutes"], description: "Time for one agent" }),
  dollars({
    title: "Agent money limit",
    path: ["limits", "agent", "dollars"],
    description: "Real money for one agent",
  }),
  toggle({
    title: "Key removal",
    path: ["keys", "enabled"],
    description:
      "Whether commands, terminals and checks start without your keys. A command runs as the same user and can read the memory and start values of the tool's own process",
    keywords: ["secrets", "environment"],
  }),
  toggle({
    title: "Ask before project settings",
    path: ["trust", "enabled"],
    description: "Whether a project's own settings and plugins wait for your yes",
    keywords: ["trust", "safety"],
  }),
  texts({
    title: "Variables kept",
    path: ["keep_env"],
    description: "Variables that commands may still see",
    keywords: ["environment"],
  }),
  toggle({
    title: "Agents in .jsonc files",
    path: ["agents", "enabled"],
    description: "Whether agent files in .jsonc are read",
  }),
  toggle({
    title: "Several edits at once",
    path: ["edits", "enabled"],
    description: "Whether several files are changed together or not at all",
  }),
  toggle({ title: "Short output", path: ["output", "enabled"], description: "Whether long output is shortened" }),
  several(
    { title: "Output to shorten", path: ["output", "kinds"], description: "Kinds of output that are shortened" },
    DEFAULTS.output.kinds,
  ),
  toggle({
    title: "Facts across a summary",
    path: ["compaction_facts", "enabled"],
    description: "Whether exact facts survive when a conversation is summarized",
    keywords: ["compaction"],
  }),
  toggle({
    title: "Observability page",
    path: ["observability", "enabled"],
    description: "Whether the page in the browser exists",
  }),
  choice({ title: "Page theme", path: ["observability", "theme"], description: "Colours of the page" }, [
    "dark",
    "light",
  ]),
  text({
    title: "Page colour",
    path: ["observability", "accent"],
    description: 'Colour of what is active on the page, as "#0a84ff"',
    keywords: ["accent", "color"],
  }),
  whole({
    title: "Page corners",
    path: ["observability", "radius"],
    description: "How round the corners of the page are",
    keywords: ["radius"],
  }),
  choice(
    { title: "Page density", path: ["observability", "density"], description: "How close the rows of the page are" },
    ["comfortable", "compact"],
  ),
  toggle({ title: "Page motion", path: ["observability", "motion"], description: "Whether the page moves" }),
  several({ title: "Page tabs", path: ["observability", "tabs"], description: "Tabs of the page" }, look.tabs),
  several({ title: "Page cards", path: ["observability", "cards"], description: "Cards of the page" }, look.cards),
  several(
    { title: "Live columns", path: ["observability", "live", "columns"], description: "Columns of the live list" },
    look.live.columns,
  ),
  several(
    { title: "Live lines", path: ["observability", "live", "show"], description: "Kinds of lines in the live list" },
    look.live.show,
  ),
  choice(
    {
      title: "Newest live line",
      path: ["observability", "live", "newest"],
      description: "Where new lines of the live list appear",
    },
    ["top", "bottom"],
  ),
  toggle({
    title: "Live timeline",
    path: ["observability", "live", "timeline"],
    description: "Whether the live list has a timeline",
  }),
]

/** The value of a row as /settings shows it. */
export function display(row: Row, value: unknown) {
  if (row.format) return row.format(value)
  return row.labels?.[row.values?.indexOf(value) ?? -1] ?? String(value)
}
