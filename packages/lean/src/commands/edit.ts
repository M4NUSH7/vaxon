export * as LeanEdit from "./edit.js"

import { isAbsolute, relative, sep } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { LeanPick } from "../pick.js"
import { LeanRpc } from "../rpc.js"
import { at, DEFAULTS } from "../settings.js"
import type { Tui } from "../tui.js"

/** Changes one setting in a dialog. True leads back to where the user came from, false when the dialog was closed. */
export type Edit = (tui: Tui) => Promise<boolean>

export interface Choice {
  readonly title: string
  readonly value: unknown
}

const ADD = "add"
const DONE = "done"

export const message = (error: unknown) => (error instanceof Error ? error.message : "The engine did not answer")

/** Writes one setting to the user's own file, or removes it without a value; a refusal is shown with its reason. */
async function save(tui: Tui, path: readonly string[], value: unknown) {
  const problems = await tui.set("user", path, value).catch((error: unknown) => [message(error)])
  if (problems.length) {
    tui.context.ui.toast.show({ variant: "error", message: problems.join("\n"), duration: 10_000 })
    return false
  }
  // The answer with the new settings can come a moment later.
  const end = Date.now() + 1_000
  const expected = value === undefined ? at(DEFAULTS, path) : value
  const same = () => isDeepStrictEqual(at(tui.settings(), path), expected)
  while (!same() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20))
  if (!same())
    tui.context.ui.toast.show({
      variant: "warning",
      message:
        value === undefined
          ? `lean.${path.join(".")} is removed from your own settings, but a project file sets a value here`
          : `lean.${path.join(".")} is saved in your own settings, but a project file sets another value here`,
      duration: 10_000,
    })
  return true
}

/** One of a few values; a switch is turned over at once. */
export const choice =
  (title: string, path: readonly string[], choices: readonly Choice[]): Edit =>
  async (tui) => {
    const current = at(tui.settings(), path)
    if (typeof current === "boolean") {
      await save(tui, path, !current)
      return true
    }
    const value = await tui.context.ui.dialog.select({ title, options: choices, current })
    if (value === undefined) return false
    await save(tui, path, value)
    return true
  }

/** A typed value. A refused one stays in the box, to be corrected. */
export const typed =
  (title: string, path: readonly string[], description: string, parse: (text: string) => unknown): Edit =>
  async (tui) => {
    const state = { text: String(at(tui.settings(), path) ?? "") }
    while (true) {
      const text = await tui.context.ui.dialog.prompt({ title, description, value: state.text })
      if (text === undefined) return false
      if (await save(tui, path, parse(text.trim()))) return true
      state.text = text
    }
  }

/** Anything that is no number is handed over as it is, so that the engine says what is allowed. */
export const number = (text: string) => (text !== "" && Number.isFinite(Number(text)) ? Number(text) : text)

const TYPED = "typed"
const REMOVE = "remove"
const BACK = "Back to the default"

/** Asks for a model. An empty text means that the present one is removed; `remove` is the entry for it. */
async function askModel(tui: Tui, title: string, current?: string, remove?: string): Promise<string | undefined> {
  const { dialog } = tui.context.ui
  const models = (tui.context.data.location.model.list(tui.context.location) ?? [])
    .filter((model) => model.enabled && ["chat", "decision"].includes(model.type ?? "chat"))
    .flatMap((model) =>
      [undefined, ...model.variants.map((variant) => variant.id).filter((id) => id !== "default")].map((variant) => ({
        name: LeanPick.name({ providerID: model.providerID, id: model.id, ...(variant ? { variant } : {}) }),
        description: model.name,
      })),
    )
  const chosen = await dialog.select<string>({
    title,
    options: [
      ...(remove === undefined ? [] : [{ title: remove, value: REMOVE }]),
      ...models.map((model) => ({ title: model.name, value: model.name, description: model.description })),
      { title: "Type a name", value: TYPED, description: "for a model that is not connected yet" },
    ],
    ...(current === undefined ? {} : { current }),
  })
  if (chosen === REMOVE) return ""
  if (chosen !== TYPED) return chosen
  const text = await dialog.prompt({
    title,
    description: '"provider/model" or "provider/model#effort"',
    value: current ?? "",
  })
  return text?.trim()
}

export const model =
  (title: string, path: readonly string[]): Edit =>
  async (tui) => {
    const mine = await own(tui, path)
    if (!mine) return false
    const current = at(tui.settings(), path)
    const removable = mine.value !== undefined
    const name = await askModel(
      tui,
      title,
      typeof current === "string" ? current : undefined,
      removable ? BACK : undefined,
    )
    if (name === undefined) return false
    await save(tui, path, name === "" && removable ? undefined : name)
    return true
  }

/** Names the folder the user is in to the engine. */
function here(tui: Tui) {
  const { directory } = tui.context.location ?? tui.context.data.location.default()
  return directory ? { location: { directory } } : undefined
}

/** Gives the choice of the model in a session back to the router; a failure is shown. */
export async function release(tui: Tui, sessionID: string) {
  const { client, ui } = tui.context
  await client
    .rpc(LeanRpc.Definition)
    .release({ sessionID }, here(tui))
    .then(
      () => ui.toast.show({ variant: "info", message: "From your next message on the router chooses again" }),
      (error: unknown) =>
        ui.toast.show({
          variant: "error",
          message: `The pick was not given back: ${message(error)}`,
          duration: 10_000,
        }),
    )
}

interface Own {
  readonly value: unknown
  readonly problems: readonly string[]
  /** The folder of the project, which can lie above the open one. */
  readonly folder?: string
}

/** What the user's own file has at a path, or the built-in value, and the refused values. Nothing when the engine did not answer. */
async function own(tui: Tui, path: readonly string[]): Promise<Own | undefined> {
  const { client, ui } = tui.context
  try {
    const [answer, folder] = await Promise.all([
      client.rpc(LeanRpc.Definition).settings({}, here(tui)),
      client.location.get(here(tui)).then(
        (location) => location.project.directory,
        () => undefined,
      ),
    ])
    return { value: at(answer.own, path) ?? at(DEFAULTS, path), problems: answer.problems, folder }
  } catch (error) {
    ui.toast.show({ variant: "error", message: `The list was not opened: ${message(error)}`, duration: 10_000 })
    return undefined
  }
}

const isText = (value: unknown) => typeof value === "string"

/** The texts of a list; what is no text cannot be shown and is not kept. */
const textsOf = (value: unknown): readonly string[] => (Array.isArray(value) ? value.filter(isText) : [])

const inside = (folder: string, file: string) => {
  const step = relative(folder, file)
  return step !== ".." && !step.startsWith(`..${sep}`) && !isAbsolute(step)
}

/** Whether a refused line names this setting and comes from a file outside the project. */
const refused = (path: readonly string[], { problems, folder }: Own) => {
  const setting = `lean.${path.join(".")}`
  return problems.some((line) => {
    const start = line.indexOf(setting)
    if (start < 0) return false
    const next = line[start + setting.length]
    if (next !== ":" && next !== ".") return false
    if (line.startsWith("lean.")) return true
    const cut = line.indexOf(": lean.")
    return cut < 0 || (folder !== undefined && !inside(folder, line.slice(0, cut)))
  })
}

/** The title, which says so when the values in force here are not the user's own. */
const named = (tui: Tui, title: string, path: readonly string[], mine: unknown, empty: unknown, own: Own) =>
  isDeepStrictEqual(at(tui.settings(), path) ?? empty, mine)
    ? title
    : refused(path, own)
      ? `${title} (a value of yours was refused)`
      : `${title} (this project uses its own list)`

interface List {
  readonly title: string
  readonly path: readonly string[]
  readonly ask: (tui: Tui, title: string, current?: string) => Promise<string | undefined>
  /** An empty list is not the default: without an entry the setting is removed, and it can go back to the default. */
  readonly optional?: boolean
}

/** A list in its order: an entry is changed or removed, or a new one is put at the end. */
const list =
  (input: List): Edit =>
  async (tui) => {
    const { dialog } = tui.context.ui
    const mine = await own(tui, input.path)
    if (!mine) return false
    const state = { entries: textsOf(mine.value), set: mine.value !== undefined }
    while (true) {
      const chosen = await dialog.select<string | number>({
        title: named(tui, input.title, input.path, state.entries, [], mine),
        options: [
          ...state.entries.map((entry, index) => ({ title: entry, value: index })),
          { title: "Add", value: ADD },
          ...(input.optional && state.set ? [{ title: BACK, value: REMOVE }] : []),
          { title: "Done", value: DONE },
        ],
      })
      if (chosen === undefined) return false
      if (chosen === DONE) return true
      if (chosen === REMOVE) {
        if (await save(tui, input.path, undefined)) return true
        continue
      }
      const index = typeof chosen === "number" ? chosen : state.entries.length
      const old = state.entries[index]
      const entry = await input.ask(tui, old === undefined ? `${input.title}: add` : `${input.title}: change`, old)
      if (entry === undefined) return false
      const next = [
        ...new Set([...state.entries.slice(0, index), ...(entry ? [entry] : []), ...state.entries.slice(index + 1)]),
      ]
      if (isDeepStrictEqual(next, state.entries)) continue
      const value = input.optional && !next.length ? undefined : next
      if (await save(tui, input.path, value)) Object.assign(state, { entries: next, set: value !== undefined })
    }
  }

export const texts = (title: string, path: readonly string[]) =>
  list({
    title,
    path,
    ask: async (tui, heading, current) =>
      (
        await tui.context.ui.dialog.prompt({
          title: heading,
          ...(current === undefined ? {} : { description: "An empty text removes it", value: current }),
        })
      )?.trim(),
  })

export const models = (title: string, path: readonly string[], optional = false) =>
  list({
    title,
    path,
    ask: (tui, heading, current) => askModel(tui, heading, current, current === undefined ? undefined : "Remove"),
    optional,
  })

/** Shows a value that only the settings file changes. */
export const shown =
  (title: string, path: readonly string[], describe: (value: unknown) => readonly string[]): Edit =>
  async (tui) => {
    const lines = [...describe(at(tui.settings(), path)), `Changed in the settings file, at lean.${path.join(".")}`]
    await tui.context.ui.dialog.alert({ title, message: lines.join("\n") })
    return true
  }

/** Any number of the known values, each on or off. */
export const several =
  (title: string, path: readonly string[], known: readonly string[]): Edit =>
  async (tui) => {
    const mine = await own(tui, path)
    if (!mine) return false
    const state = { on: textsOf(mine.value), last: undefined as string | undefined }
    while (true) {
      const chosen = await tui.context.ui.dialog.select<string>({
        title: named(tui, title, path, state.on, [], mine),
        options: [
          ...known.map((name) => ({ title: name, value: name, footer: state.on.includes(name) ? "on" : "off" })),
          { title: "Done", value: DONE },
        ],
        ...(state.last === undefined ? {} : { current: state.last }),
      })
      if (chosen === undefined) return false
      if (chosen === DONE) return true
      const next = state.on.includes(chosen) ? state.on.filter((name) => name !== chosen) : [...state.on, chosen]
      state.last = chosen
      if (await save(tui, path, next)) state.on = next
    }
  }

/** One model for each name; a name without one is left to the other rules. */
export const modelByName =
  (title: string, path: readonly string[], known: readonly string[]): Edit =>
  async (tui) => {
    const mine = await own(tui, path)
    if (!mine) return false
    const state = {
      models: Object.fromEntries(
        Object.entries(Object(mine.value)).filter((entry): entry is [string, string] => isText(entry[1])),
      ) as Readonly<Record<string, string>>,
    }
    while (true) {
      const name = await tui.context.ui.dialog.select<string>({
        title: named(tui, title, path, state.models, {}, mine),
        options: [
          ...[...new Set([...known, ...Object.keys(state.models)])].map((name) => ({
            title: name,
            value: name,
            footer: state.models[name] ?? "not set",
          })),
          { title: "Done", value: DONE },
        ],
      })
      if (name === undefined) return false
      if (name === DONE) return true
      const current = state.models[name]
      const chosen = await askModel(tui, `${title}: ${name}`, current, current === undefined ? undefined : "Remove")
      if (chosen === undefined) return false
      const { [name]: _, ...others } = state.models
      if (chosen === "") {
        if (await save(tui, path, others)) state.models = others
        continue
      }
      if (await save(tui, [...path, name], chosen)) state.models = { ...others, [name]: chosen }
    }
  }
