export * as LeanGit from "./lean-git.js"

import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { LeanKeyRule } from "@vaxon/lean/keys/rule"
import type { LeanRuntime } from "@vaxon/lean/runtime"
import { LeanTrust } from "@vaxon/lean/trust/index"
import { FSUtil } from "@vaxon/util/fs-util"
import { Hash } from "@vaxon/util/hash"
import { Global } from "@vaxon/util/global"
import { Context, Effect } from "effect"
import { parse, type ParseError } from "jsonc-parser"

type Lean = Pick<LeanRuntime.Runtime, "removing" | "environment">
type Variables = Readonly<Record<string, string | undefined>>

interface Folder {
  readonly lean: Lean
  readonly directory: string
  /** The main folder, when `directory` is a worktree of it. */
  readonly canonical: string
}

// [SOT:registry:lean-git] the runtimes by open project folder; the git service is global and cannot depend on them
const open = new Set<Folder>()

/** Lets git calls in this project follow its settings until the scope ends. */
export const add = (lean: Lean, project: { readonly directory: string; readonly canonical: string }) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const folder = { lean, directory: real(project.directory), canonical: real(project.canonical) }
      open.add(folder)
      return folder
    }),
    (folder) => Effect.sync(() => void open.delete(folder)),
  )

/**
 * The variables for a git or hg process in `cwd` that also inherits those of this process: its `own`, and each
 * inherited one that has to go as `undefined`, which the spawner deletes. It never fails: git may be needed to repair
 * the settings.
 */
export const environment = Effect.fn("LeanGit.environment")(function* (cwd: string, own?: Variables) {
  const states = new Map<Folder, "on" | "off" | "broken">()
  for (const folder of open)
    states.set(
      folder,
      yield* folder.lean.removing.pipe(
        Effect.match({ onFailure: () => "broken" as const, onSuccess: (on) => (on ? "on" : "off") }),
      ),
    )
  const removing = (folders: readonly Folder[]) =>
    folders.find((folder) => states.get(folder) === "on") ?? folders.find((folder) => states.get(folder) === "broken")
  const folders = [...states.keys()]
  const following = () => {
    const near = nearest(folders, real(cwd))
    // A folder that is not open follows the one that removes keys.
    return removing(near.length ? near : folders)
  }
  // Nothing is looked up on disk while no open folder removes keys.
  const folder = removing(folders) && following()
  // The first calls find the project before any settings are known, so they go without the keys of the fixed list.
  if (folders.length && !folder) return own

  const windows = process.platform === "win32"
  // On Windows a name in another case is the same variable.
  const spelled = (name: string) => (windows ? name.toUpperCase() : name)
  const names = new Set(Object.keys(own ?? {}).map(spelled))
  const before = Object.fromEntries(Object.entries(process.env).filter(([name]) => !names.has(spelled(name))))
  const listed = () => LeanKeyRule.removed("git", before, [], { model: [], other: [], values: [] }, windows)
  const removed = folder
    ? yield* folder.lean.environment("git", before).pipe(
        Effect.map((after) => Object.keys(before).filter((name) => after[name] === undefined)),
        Effect.orElseSucceed(listed),
      )
    : listed()
  if (!removed.length) return own
  return { ...own, ...Object.fromEntries(removed.map((name) => [name, undefined])) }
})

// A file that exists has no hooks in it. On Windows /dev/null and NUL can be folders of the repository, so it is this program.
const NO_HOOKS = process.platform === "win32" ? process.execPath.replaceAll("\\", "/") : "/dev/null"

/** What keeps git from running a hook, or a program that the repository names for fetching an object that is missing. */
export const BARRIER = {
  flags: ["-c", `core.hooksPath=${NO_HOOKS}`],
  // Git before 2.45 knows only the first one, which no setting of the repository can overrule.
  env: { GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1" },
}

/** Set around the calls that find a project, so that a clone or a fetch the user asks for never gets the barrier. */
export const Barred = Context.Reference<boolean>("@vaxon/LeanGit/Barred", { defaultValue: () => false })

/** What keeps hg from reading the settings of the repository, which can name code to load. */
export const SKIP_HGRC = { HGRCSKIPREPO: "1" }

/** Whether projects need a yes, by the user's own files, for the calls that find a project before settings are loaded. */
export const asks = Effect.fn("LeanGit.asks")(function* (config: string) {
  // The settings depend on the project, so this module cannot import them when it loads.
  const { ConfigDiscovery } = yield* Effect.promise(() => import("./config/discovery.js"))
  const inside = (directory: string) =>
    ConfigDiscovery.names.map((name) => attempt(() => file(path.join(directory, name))))
  const named = process.env.VAXON_CONFIG
  const texts = [
    ...inside(config),
    named ? attempt(() => file(path.resolve(named))) : undefined,
    process.env.VAXON_CONFIG_CONTENT,
    ...inside(ConfigDiscovery.systemDirectory()),
  ]
  return LeanTrust.enabled(
    texts.map((text) => {
      const errors: ParseError[] = []
      const value: unknown = text && parse(text, errors, { allowTrailingComma: true })
      return !errors.length && typeof value === "object" && value !== null && "lean" in value ? value.lean : undefined
    }),
  )
})

/** What waits for a yes: nothing, the `rest` after one that was only for the shown programs, or `all`. */
export type Waiting = false | "rest" | "all"

/** Everything waits while a question is open, or when nobody ever asked, as for a project without settings. */
export const waiting = Effect.fn("LeanGit.waiting")(function* (
  lean: Pick<LeanRuntime.Runtime, "settings">,
  trust: (Pick<LeanTrust.Trust, "question"> & Partial<Pick<LeanTrust.Trust, "allow">>) | undefined,
  project: { readonly directory: string; readonly canonical: string },
): Effect.fn.Return<Waiting, never, FSUtil.Service | Global.Service> {
  // Without this part nobody asks for a yes, as in stock.
  if (!trust || !lean.settings().trust.enabled) return false
  if (yield* trust.question) return "all"
  const fs = yield* FSUtil.Service
  const { data } = yield* Global.Service
  const answers: unknown = attempt(() => JSON.parse(readFileSync(path.join(data, "trust.json"), "utf8")))
  const given = (directory: string): readonly unknown[] => {
    if (typeof answers !== "object" || answers === null) return []
    const found: unknown = Object.entries(answers).find(([name]) => name === directory)?.[1]
    return Array.isArray(found) ? found : []
  }
  const directory = yield* fs.resolve(project.directory)
  // A worktree in the tool's own folder has the answer of the project it was made from.
  const made = FSUtil.contains(yield* fs.resolve(path.join(data, "worktree")), directory)
  const all = [...given(directory), ...(made ? given(yield* fs.resolve(project.canonical)) : [])]
  if (!all.length) return "all"
  // A yes that was only ever about programs covers those lines, and nothing else that git can start.
  if (!all.every((hash) => String(hash).startsWith(LeanTrust.PROGRAMS))) return false
  const { lines, unread } = programs(project.directory)
  // Without a program there is nothing that the yes was about.
  if (!lines.length && !unread) return "all"
  if (!unread && all.includes(programsHash(lines))) return "rest"
  // Nobody watches .git/config: reading everything again is what brings the new question up.
  yield* trust.allow?.("") ?? Effect.void
  return "all"
})

/** A line of `.git/config` that names a program, or a place where git finds more of them. */
export interface Program {
  readonly setting: string
  readonly value: string
}

/** What the own config of a repository names, and whether it may name more than could be read. */
export interface Programs {
  readonly lines: readonly Program[]
  readonly unread: boolean
}

const NAMES_PROGRAM =
  /^(?:filter\..*\.(?:clean|smudge|process)|diff\..*\.(?:command|textconv)|diff\.external|merge\..*\.driver|core\.fsmonitor|include\.path|includeif\..*\.path)$/s
/** A plain on or off means the file monitor of git itself. */
const PLAIN = /^(?:true|false|yes|no|on|off|[01])?$/i

/** The hash of a yes to exactly these lines. */
export const programsHash = (named: readonly Program[]) =>
  LeanTrust.PROGRAMS + Hash.sha256(JSON.stringify(named.map((item) => [item.setting, item.value]).toSorted()))

/** The programs that the own config of the repository in this folder names; an unreadable one names none. */
export function programs(directory: string): Programs {
  const texts = attempt(() => {
    const dot = path.join(directory, ".git")
    const stat = statSync(dot, { throwIfNoEntry: false })
    return stat && configs(stat.isDirectory() ? dot : (linked(directory, dot) ?? dot))
  })
  const lines = (texts ?? []).flatMap(entries).flatMap(({ setting, value, written }) => {
    if (!written || !NAMES_PROGRAM.test(setting) || (setting === "core.fsmonitor" && PLAIN.test(value ?? ""))) return []
    return [{ setting, value: written }]
  })
  return { lines, unread: (texts ?? []).some(unread) }
}

/** The settings that start a program for the status or the diff. */
const STARTS = /(?<![a-z0-9-])(?:clean|smudge|process|command|textconv|external|fsmonitor)[ \t]*=/gi
const STARTING = /\.(?:clean|smudge|process|command|textconv|external|fsmonitor)$/

/** Whether a text has more places for such a setting, comments included, than `entries` read. */
const unread = (text: string) =>
  (text.match(STARTS)?.length ?? 0) >
  entries(text).filter((item) => item.value !== undefined && STARTING.test(item.setting)).length

interface Entry {
  readonly setting: string
  /** What git takes the value for; undefined for a name without `=`. */
  readonly value?: string
  /** The value with its quotes and comment, on one line. */
  readonly written: string
}

/** Every setting in the text of a git config file, read as git does; after a line that git refuses it goes on. */
export function entries(text: string): readonly Entry[] {
  const source = text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n")
  const found: Entry[] = []
  let section = ""
  let at = 0
  while (at < source.length) {
    const rest = source.slice(at, lineEnd(source, at))
    const blank = /^(?:[ \t\r]+|[#;].*)/s.exec(rest)
    const head = /^\[([A-Za-z0-9.-]*)(?:[ \t\r]+"((?:\\.|[^"\\])*)")?\]/s.exec(rest)
    const name = /^([A-Za-z][A-Za-z0-9-]*)[ \t]*(=|$)/.exec(rest)
    if (blank) at += blank[0].length
    else if (head) {
      section = `${head[1]!.toLowerCase()}${head[2] === undefined ? "" : `.${head[2].replace(/\\(.)/gs, "$1")}`}.`
      at += head[0].length
    } else if (name) {
      const setting = section + name[1]!.toLowerCase()
      at += name[0].length
      if (!name[2]) found.push({ setting, written: "" })
      else {
        const read = valueAt(source, at)
        at = read.end
        if (read.value !== undefined) found.push({ setting, value: read.value, written: read.written })
      }
    } else at = lineEnd(source, at) + 1
    if (source[at] === "\n") at++
  }
  return found
}

const lineEnd = (source: string, from: number) => {
  const end = source.indexOf("\n", from)
  return end < 0 ? source.length : end
}

const ESCAPES: Readonly<Record<string, string>> = { t: "\t", b: "\b", n: "\n", "\\": "\\", '"': '"' }

/** The value that starts here. It has none when git refuses it: for an unknown escape or a quote that stays open. */
function valueAt(source: string, start: number) {
  let value = ""
  let written = ""
  /** The length without the blanks at the end. */
  let kept = 0
  let quoted = false
  for (let at = start; ; at++) {
    const char = source[at]
    if (char === undefined || char === "\n")
      return { end: at, value: quoted ? undefined : value.slice(0, kept), written: written.trim() }
    if (!quoted && (char === "#" || char === ";")) {
      const end = lineEnd(source, at)
      return { end, value: value.slice(0, kept), written: (written + source.slice(at, end)).trim() }
    }
    if (char === "\\") {
      const next = source[++at]
      // The end of the line is the only thing that a backslash takes away, and never in a comment.
      if (next === undefined || next === "\n") {
        kept = value.length
        continue
      }
      if (ESCAPES[next] === undefined) return { end: lineEnd(source, at), value: undefined, written }
      value += ESCAPES[next]
      written += char + next
      kept = value.length
      continue
    }
    written += char
    if (char === '"') quoted = !quoted
    else if (quoted || !" \t\r".includes(char)) value += char
    else {
      if (value) value += char
      continue
    }
    kept = value.length
  }
}

/** Git takes the path of a `.git` file as it is, up to the end of the line. */
function linked(root: string, dot: string) {
  const target = /^gitdir: ([^]*?)[\r\n]*$/.exec(readFileSync(dot, "utf8"))?.[1]
  return target === undefined ? undefined : path.resolve(root, target)
}

/** The texts of the config files that git reads for this `.git`. */
function configs(store: string) {
  const shared = file(path.join(store, "commondir"))?.replace(/[\r\n]+$/, "")
  const main = path.join(shared === undefined ? store : path.resolve(store, shared), "config")
  return [main, path.join(store, "config.worktree")].map((item) => file(item) ?? "")
}

/**
 * Whether the repository around a folder can name a program for git to start; only text is read, and unreadable means
 * yes. The folder `known` has a yes to its programs, so the search ends there.
 */
export function startsPrograms(cwd: string, known?: string) {
  const end = known && real(known)
  for (let root = real(cwd); root !== end; root = path.dirname(root)) {
    try {
      const dot = path.join(root, ".git")
      const stat = statSync(dot, { throwIfNoEntry: false })
      const store = (stat?.isFile() ? linked(root, dot) : undefined) ?? dot
      if (stat && ((!stat.isDirectory() && !present(path.join(store, "HEAD"))) || namesProgram(store))) return true
      if (stat && present(path.join(store, "HEAD"))) return false
      // Git also takes a folder that is laid out like the inside of `.git`.
      if (present(path.join(root, "HEAD")) && namesProgram(root)) return true
    } catch {
      return true
    }
    if (root === path.dirname(root)) return false
  }
  return false
}

/** Whether the config that git reads for this `.git` has a part that names a program, or that leads to another file. */
function namesProgram(store: string) {
  const texts = configs(store)
  const text = texts.join("\n")
  return (
    texts.some(unread) ||
    /\[(?:filter|include|includeif)\b/i.test(text) ||
    (/\[diff\b/i.test(text) && /\b(?:command|textconv|external)\b/i.test(text)) ||
    // A plain on or off means the file monitor of git itself.
    /\bfsmonitor[ \t]*=(?![ \t]*(?:(?:true|false|yes|no|on|off|[01])|"(?:true|false|yes|no|on|off|[01])")?[ \t]*(?:[#;]|\r?\n|$))/i.test(
      text,
    )
  )
}

const present = (item: string) => lstatSync(item, { throwIfNoEntry: false }) !== undefined

/** The text of a file, undefined when there is none; anything else in its place is an error. */
function file(item: string) {
  const stat = statSync(item, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile()) throw new Error("not a file")
  return readFileSync(item, "utf8")
}

/** The open folders whose project `cwd` belongs to; several when parts of one project are open. */
function nearest(folders: readonly Folder[], cwd: string) {
  const deepest = (key: "directory" | "canonical", target: string) => {
    const found = folders.filter((folder) => FSUtil.contains(folder[key], target))
    const depth = Math.max(...found.map((folder) => folder[key].length))
    return found.filter((folder) => folder[key].length === depth)
  }
  const linked = worktree(cwd)
  const around = deepest("directory", cwd)
  if (!linked) return around.length ? around : deepest("canonical", cwd)
  // A worktree can lie inside the folder of another project, so its own project goes before what surrounds it.
  const exact = around.filter((folder) => FSUtil.contains(linked.root, folder.directory))
  return (
    [exact, deepest("directory", linked.store), deepest("canonical", linked.store), around].find(
      (found) => found.length,
    ) ?? []
  )
}

/** The linked worktree around a folder, and where its main repository keeps the data of it. */
function worktree(cwd: string) {
  for (let root = cwd; ; root = path.dirname(root)) {
    const file = path.join(root, ".git")
    const stat = statSync(file, { throwIfNoEntry: false })
    if (stat?.isDirectory()) return
    if (stat) {
      const store = attempt(() => /^gitdir: (.+)/.exec(readFileSync(file, "utf8"))?.[1]?.trim())
      return store ? { root, store: real(path.resolve(root, store)) } : undefined
    }
    if (root === path.dirname(root)) return
  }
}

// One spelling, so that a link or a short name on Windows does not hide that a folder is open.
const real = (directory: string) => attempt(() => realpathSync.native(directory)) ?? path.resolve(directory)

function attempt<A>(run: () => A) {
  try {
    return run()
  } catch {
    return undefined
  }
}
