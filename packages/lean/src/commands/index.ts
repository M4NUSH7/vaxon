export * as LeanCommands from "./index.js"

import type { KeymapCommand } from "@vaxon/plugin/tui/context"
import type { Receipt } from "../lines.js"
import type { Route } from "../services.js"
import { at, enabled, gaps, type Feature } from "../settings.js"
import type { Register, Status, Tui } from "../tui.js"
import { LeanEdit } from "./edit.js"
import { LeanPageLink } from "./page.js"
import { LeanRows } from "./rows.js"

/** One line of what is known now; choosing it shows the whole text. */
interface Fact {
  readonly title: string
  readonly text: string
}

/** Something that can be done now, in the session on screen. */
interface Action {
  readonly title: string
  readonly run: (tui: Tui, sessionID: string) => Promise<void>
}

interface Panel {
  readonly title: string
  /** Parts of the lean section whose rows and problems belong here. */
  readonly parts: readonly string[]
  /** Settings of another part that belong here too, by their path. */
  readonly also?: readonly string[]
  readonly facts: (status: Status) => readonly Fact[]
  readonly actions?: (status: Status) => readonly Action[]
}

const PICKED: Readonly<Record<Route["pickedBy"], string>> = {
  user: "you; the router leaves it alone",
  agent_file: "the file of the agent",
  fixed: "a fixed choice",
  risk: "a risk path",
  router: "the router",
  escalation: "failed checks",
}

const GIVEN_BACK = "you, until your next message; then the router chooses again"
/** Starts the values of the actions; the settings are named by their path. */
const ACTION = "action:"

const ROUTE: Panel = {
  title: "Route",
  parts: ["router", "decision", "budget"],
  facts: ({ route, picked, spentUsd }) => [
    ...(route
      ? [
          { title: "Model", text: route.model },
          { title: "Reason", text: route.why },
          { title: "Chosen by", text: route.pickedBy === "user" && !picked ? GIVEN_BACK : PICKED[route.pickedBy] },
          { title: "Task", text: `${route.taskKind}, ${route.risk} risk` },
        ]
      : [{ title: "Model", text: "Nothing was chosen yet in this session" }]),
    ...(route?.leftOut ? [{ title: "Left out", text: route.leftOut }] : []),
    { title: "Spent in this project", text: LeanRows.money(spentUsd) },
  ],
  actions: ({ picked }) =>
    picked ? [{ title: "Let the router choose again in this session", run: LeanEdit.release }] : [],
}

const RECEIPT: Panel = {
  title: "Receipt",
  parts: ["checks"],
  facts: ({ receipt }) =>
    receipt
      ? [
          { title: "Result", text: [receipt.verdict, receipt.why].filter(Boolean).join(": ") },
          ...receipt.checks.map((check) => ({ title: check.command, text: state(check) })),
          ...(receipt.weakened.length
            ? [{ title: "Tests removed or weakened", text: receipt.weakened.join(", ") }]
            : []),
        ]
      : [{ title: "Result", text: "Nothing was checked yet in this session" }],
}

const MEMORY: Panel = {
  title: "Memory",
  parts: ["memory"],
  also: ["ask.memory_hint", "ask.hint"],
  facts: ({ memory }) => [
    { title: "Facts", text: String(memory.facts) },
    {
      title: "Last write",
      text: memory.lastWrite === undefined ? "never" : new Date(memory.lastWrite).toLocaleString(),
    },
    ...(memory.intact ? [] : [{ title: "Warning", text: "A stored fact was changed outside the tool" }]),
  ],
}

function state(check: Receipt["checks"][number]) {
  const exit = check.exit === undefined ? "" : ` with exit code ${check.exit}`
  return `${check.level} check ${check.state === "not_run" ? "not run" : check.state}${exit}${check.why ? `: ${check.why}` : ""}`
}

/** A project budget that stops nothing, because neither the log nor the limits count what is spent. */
const uncounted = ({ router, log, limits }: NonNullable<ReturnType<Tui["settings"]>>) =>
  (router.mode === "auto" || router.mode === "fixed") && !log.enabled && !limits.enabled
    ? [
        "lean.budget.per_project: nothing counts what is spent while lean.log.enabled and lean.limits.enabled are off, so this budget stops nothing",
      ]
    : []

/** Shows what is known and the settings below it, and comes back after each change. */
async function show(tui: Tui, panel: Panel) {
  const { dialog, router } = tui.context.ui
  const last = { value: undefined as string | undefined }
  while (true) {
    const settings = tui.settings()
    if (!settings) return
    const route = router.current()
    const sessionID = route.type === "session" ? route.sessionID : undefined
    const status = await tui.status(sessionID).catch(() => undefined)
    const facts = status ? panel.facts(status) : [{ title: "Now", text: "The engine did not answer" }]
    const actions = (status && sessionID !== undefined && panel.actions?.(status)) || []
    const mine = (line: string) => panel.parts.some((part) => line.includes(`lean.${part}`))
    const notes = [...tui.problems(), ...gaps(settings)].filter(mine).map((text) => ({ title: "Attention", text }))
    const budget = uncounted(settings)
      .filter(mine)
      .map((text) => ({ title: "Budget not counted", text }))
    const known = [...notes, ...budget, ...facts]
    const rows = LeanRows.ROWS.filter(
      (row) => panel.parts.includes(row.path[0]!) || panel.also?.includes(row.path.join(".")),
    )
    const chosen = await dialog.select<string>({
      title: panel.title,
      options: [
        ...known.map((fact, index) => ({
          title: fact.title,
          description: fact.text,
          value: String(index),
          category: "Now",
        })),
        ...actions.map((action, index) => ({ title: action.title, value: `${ACTION}${index}`, category: "Now" })),
        ...rows.map((row) => ({
          title: row.title,
          footer: LeanRows.display(row, at(settings, row.path)),
          value: row.path.join("."),
          category: "Settings",
        })),
      ],
      ...(last.value === undefined ? {} : { current: last.value }),
    })
    if (chosen === undefined) return
    const fact = known[Number(chosen)]
    if (fact) return dialog.alert({ title: fact.title, message: fact.text })
    const action = actions.find((_, index) => chosen === `${ACTION}${index}`)
    if (action && sessionID !== undefined) {
      await action.run(tui, sessionID)
      continue
    }
    last.value = chosen
    if (!(await rows.find((row) => row.path.join(".") === chosen)?.edit(tui))) return
  }
}

export const make =
  (browser: (url: string) => Promise<unknown>): Register =>
  (tui) => {
    const command = (feature: Feature, name: string, title: string, run: () => Promise<void>) => ({
      feature,
      command: {
        id: `lean.${name}`,
        title,
        group: "Lean",
        palette: true,
        slash: { name },
        run: () => void run(),
      } satisfies KeymapCommand,
    })
    const commands = [
      command("router", "route", "Show the chosen model and the router settings", () => show(tui, ROUTE)),
      command("checks", "receipt", "Show what was checked, what was not, and why", () => show(tui, RECEIPT)),
      command("memory", "memory", "Show the memory of this project", () => show(tui, MEMORY)),
      command("observability", "observability", "Open the page about this project in the browser", () =>
        LeanPageLink.open(tui, browser),
      ),
    ]
    const rows = LeanRows.ROWS.map(({ edit, dialog, ...row }) => ({
      ...row,
      ...(dialog
        ? {
            open: () =>
              void edit(tui).then((back) => {
                if (back) tui.context.keymap.dispatch("vaxon.settings")
              }),
          }
        : {}),
    }))
    return {
      commands: () => {
        const settings = tui.settings()
        if (!settings) return []
        const on = enabled(settings)
        return commands.filter((item) => on[item.feature]).map((item) => item.command)
      },
      settings: () => (tui.settings() ? rows : []),
    }
  }

/** Commands and the rows of the group in /settings. Both lists are read again whenever a setting changes. */
export const register: Register = make(LeanPageLink.browse)
