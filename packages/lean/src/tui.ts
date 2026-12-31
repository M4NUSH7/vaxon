export * as LeanTui from "./tui.js"

import type { Rpc } from "@vaxon/schema/rpc"
import { Plugin } from "@vaxon/plugin/tui"
import type { KeymapCommand } from "@vaxon/plugin/tui/context"
import { createEffect, createSignal, on, onCleanup } from "solid-js"
import { LeanChecksRpc } from "./checks/rpc.js"
import { LeanCommands } from "./commands/index.js"
import { LeanRpc } from "./rpc.js"
import { at, type Settings, type Source } from "./settings.js"
import { LeanTyped } from "./typed.js"

type Methods = (typeof LeanRpc.Definition)["methods"]
export type Status = Rpc.Output<Methods["status"]["output"]>

/** One row of the group in /settings. It behaves like the rows of the engine: left and right change the value. */
export interface SettingRow {
  readonly title: string
  readonly description: string
  /** Path below "lean" in the settings file, which also identifies the row. */
  readonly path: readonly string[]
  readonly values?: readonly unknown[]
  readonly labels?: readonly string[]
  readonly step?: number
  readonly min?: number
  readonly max?: number
  readonly format?: (value: unknown) => string
  readonly keywords?: readonly string[]
  /** Opens a dialog for a value that cannot be stepped through, such as a list. */
  readonly open?: () => void
}

export interface Tui {
  /** The engine's own dialogs, toasts, keys, theme tokens, client and data. */
  readonly context: Plugin.Context
  /** Settings in force where the user is now; nothing until the engine has answered. Reactive. */
  readonly settings: () => Settings | undefined
  /** Refused values of the settings files, one line each. Reactive. */
  readonly problems: () => readonly string[]
  /** Writes one setting; the answer names what was refused. */
  readonly set: (target: Source["scope"], path: readonly string[], value: unknown) => Promise<readonly string[]>
  readonly status: (sessionID?: string) => Promise<Status>
}

export interface Setup {
  readonly commands: () => readonly KeymapCommand[]
  readonly settings: () => readonly SettingRow[]
}

export type Register = (tui: Tui) => Setup

const [active, setActive] = createSignal<{ readonly tui: Tui; readonly setup: Setup }>()

const [receipts, setReceipts] = createSignal<Readonly<Record<string, string | undefined>>>({})

/** The result of the checks of the last turn of a session, as one line; nothing while a turn runs. Reactive. */
export const receipt = (sessionID: string) => receipts()[sessionID]

/** Rows that /settings shows in the group "Lean". */
export const settingRows = () => active()?.setup.settings() ?? []

export const settingValue = (path: readonly string[]) => at(active()?.tui.settings(), path)

/** Writes a row of /settings; a refused value is thrown, so the dialog shows why. */
export async function writeRow(path: readonly string[], value: unknown) {
  const problems = (await active()?.tui.set("user", path, value)) ?? ["The settings are not loaded yet"]
  if (problems.length) throw new Error(problems.join("\n"))
}

/** What the person typed into a prompt box; nothing while the log is off or not known to be on. */
export const typed = (area: Parameters<typeof LeanTyped.text>[0]) =>
  active()?.tui.settings()?.log.enabled ? LeanTyped.text(area) : undefined

/** Tells the log what was typed for a message, before the message itself. It never fails. */
export async function mark(input: LeanTyped.Mark) {
  const tui = active()?.tui
  if (tui) await LeanTyped.send(tui.context.client, input)
}

// [SOT:seam:tui] the one built-in part of the terminal interface: commands and the settings group
export const plugin = (register: Register) =>
  Plugin.define({
    id: "vaxon.lean",
    setup(context) {
      context.ui.slot({
        append: "app",
        render() {
          const tui = connect(context)
          const setup = register(tui)
          setActive({ tui, setup })
          onCleanup(() => setActive(undefined))
          context.keymap.layer(() => ({ mode: "global", commands: setup.commands() }))
          return null
        },
      })
    },
  })

export default plugin(LeanCommands.register)

function connect(context: Plugin.Context): Tui {
  const [current, setCurrent] = createSignal<Rpc.Output<Methods["settings"]["output"]>>()
  const rpc = context.client.rpc(LeanRpc.Definition)
  const options = () => {
    const directory = (context.location ?? context.data.location.default()).directory
    return directory ? { location: { directory } } : undefined
  }
  const turn = { value: 0 }
  const load = async () => {
    const mine = ++turn.value
    // An engine without this part answers with an error; everything then stays as if it were off.
    const next = await rpc.settings({}, options()).catch(() => undefined)
    if (mine === turn.value) setCurrent(next)
  }
  onCleanup(rpc.events.on("changed", () => void load()))
  const keep = (sessionID: string, line?: string) => {
    setReceipts((all) => ({ ...all, [sessionID]: line }))
  }
  onCleanup(
    context.client.rpc(LeanChecksRpc.Definition).events.on("receipt", ({ data }) => keep(data.sessionID, data.line)),
  )
  onCleanup(context.data.on("session.execution.started", (event) => keep(event.data.sessionID)))
  onCleanup(context.data.on("server.connected", () => void load()))
  // The engine loads its parts after the connection, so the first question can come too early.
  onCleanup(context.data.on("plugin.updated", () => void load()))
  createEffect(
    on(
      () => options()?.location.directory,
      () => void load(),
    ),
  )
  return {
    context,
    settings: () => current()?.settings,
    problems: () => current()?.problems ?? [],
    set: async (target, path, value) => {
      const [first, ...rest] = path
      if (first === undefined) return ["No setting was named"]
      const { problems } = await rpc.set({ target, path: [first, ...rest], value: value as never }, options())
      await load()
      return problems
    },
    status: (sessionID) => rpc.status(sessionID === undefined ? {} : { sessionID }, options()),
  }
}
