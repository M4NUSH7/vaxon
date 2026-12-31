export * as LeanFolder from "./folder.js"

import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import type { Lean } from "./lean.js"
import { LeanSqlite } from "./sqlite.js"
import { LeanTrust } from "./trust/index.js"

/** The `.lean` folder of a project. Paths are below it, with forward slashes. */
export interface Folder {
  /** Whether the user's own folder is there and holds this. An unknown folder is moved aside first. */
  readonly has: (name?: string) => boolean
  /** The path of a file or folder in it; throws when a link is on the way. */
  readonly file: (name: string) => string
  /** Makes the user's own folder, and one in it, where they are missing. */
  readonly prepare: (name?: string) => string
  /** The path of a database in it that is ready to be opened. */
  readonly database: (name: string) => string
  /** The same for one that says whose it is. No other program looks at it in this folder until `use` returns. */
  readonly owned: <A>(name: string, use: (own: Owned) => A) => A
}

export interface Owned {
  readonly file: string
  /** The id of the folder. */
  readonly owner: string
  /** The folder is from before it had an id, and none of its databases was opened as its own since. */
  readonly adopted: boolean
  /** Moves a foreign file away, so that `file` is a new one; throws when it cannot. The user is told either way. */
  readonly aside: () => void
}

/** In the folder and, as the name of a file, in the user's data: a project cannot bring one that is in both. */
const ID = "id"
const KNOWN = "lean-folders"
/** What the file in the user's data says of a folder that was there before its id. */
const ADOPTED = "adopted"
const SIDES = ["-journal", "-wal", "-shm"]
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const IGNORE = ".gitignore"
const GIT_LIMIT_MS = 10_000
/** All that git gets to see, so no key of the user is among it. */
const GIT_ENV = ["PATH", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "XDG_CONFIG_HOME", "SYSTEMROOT"]

/** What is at a path itself, never what a link there leads to; nothing when it is free. */
export function look(file: string): Stats | undefined {
  try {
    return lstatSync(file)
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return
    throw error
  }
}

/** Keeps other users of this PC out. A disk without such rights stays as it is, and Windows has them from the folder above. */
function restrict(file: string, info: Stats) {
  if (process.platform === "win32" || (info.mode & 0o077) === 0) return
  try {
    chmodSync(file, info.isDirectory() ? 0o700 : 0o600)
  } catch {}
}

/** Makes a database file that only the user can read, or an existing one so. What is wrong with it, SQLite says better. */
export function secure(file: string) {
  if (file === ":memory:") return
  try {
    closeSync(openSync(file, "a", 0o600))
    restrict(file, lstatSync(realpathSync(file)))
  } catch {}
}

// [SOT:policy:lean-folder] whether a `.lean` is the user's own, and that nothing in it is reached through a link
export function make(lean: Pick<Lean, "folders" | "settings">, moved: (line: string) => void): Folder {
  const root = lean.folders.lean
  const known = path.join(lean.folders.data, KNOWN)

  /** Looks at each step below the folder and refuses a link; on Windows a junction is one too. */
  function file(name: string) {
    let at = root
    for (const part of name.split("/")) {
      if (part === "..") throw new Error(`${name} is outside of ${root}`)
      at = path.join(at, part)
      const info = look(at)
      if (info?.isSymbolicLink()) throw new Error(`${at} is a link, so it is not used`)
      if (info) restrict(at, info)
    }
    return at
  }

  function register(note = "") {
    const id = randomUUID()
    mkdirSync(known, { recursive: true, mode: 0o700 })
    writeFileSync(path.join(known, id), note, { mode: 0o600 })
    return id
  }

  /** One program at a time. SQLite holds the lock, so it ends with the program that has it. */
  function alone<A>(name: string, body: () => A) {
    mkdirSync(known, { recursive: true, mode: 0o700 })
    const lock = LeanSqlite.open(path.join(known, `${name}.lock`))
    try {
      return lock.transaction(body)
    } finally {
      lock.close()
    }
  }

  function recognized() {
    const info = look(path.join(root, ID))
    if (!info?.isFile() || info.size > 100) return false
    const id = readFileSync(path.join(root, ID), "utf8").trim()
    return UUID.test(id) && existsSync(path.join(known, id))
  }

  /** One that this tool made before there was an id gets one now. */
  function adopt() {
    if (look(path.join(root, ID))) return recognized()
    if (lean.settings().trust.enabled && !approved(lean.folders)) return false
    // Also when git cannot say.
    if (tracked(root) !== false) return false
    return alone("adopt", () => {
      // A second id would make what another process stored under the first one foreign.
      if (look(path.join(root, ID))) return recognized()
      const id = register(ADOPTED)
      const next = path.join(root, `${ID}.${id}`)
      writeFileSync(next, id, { mode: 0o600, flag: "wx" })
      // In one step, because another process may read it meanwhile.
      renameSync(next, path.join(root, ID))
      return true
    })
  }

  /** A path with a name of its own for something that is moved aside; `sides` are free there too. */
  function unknown(file: string, sides: readonly string[] = []) {
    const name = `${file}.unknown-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`
    let target = name
    for (let next = 2; ["", ...sides].some((side) => look(target + side)); next++) target = `${name}-${next}`
    return target
  }

  function aside(info: Stats) {
    // Another process may have done the same since this folder was looked at.
    const now = look(root)
    if (!now || now.ino !== info.ino) return
    const target = unknown(root)
    renameSync(root, target)
    moved(
      `${LeanTrust.clean(root)} was not made by this tool for you, so nothing in it is used. It is now ${path.basename(target)}, and a new one is started.`,
    )
    if (!info.isDirectory()) return
    // It may hold logs of the user as well.
    restrict(target, info)
    const ignore = path.join(target, IGNORE)
    if (ignored(ignore)) return
    if (look(ignore)) renameSync(ignore, `${ignore}.unknown`)
    writeFileSync(ignore, "*\n", { mode: 0o600, flag: "wx" })
  }

  /** The file itself goes last: what stays beside a new one would be taken for a part of it. */
  function databaseAside(file: string) {
    const target = unknown(file, SIDES)
    const done: string[] = []
    const why = `${LeanTrust.clean(file)} was not made by this tool in this folder, so nothing in it is used.`
    try {
      for (const side of [...SIDES.filter((side) => look(file + side)), ""]) {
        renameSync(file + side, target + side)
        done.push(side)
      }
    } catch (cause) {
      moved(`${why} It could not be moved aside, so nothing is stored either until it is gone.`)
      for (const side of done) renameSync(target + side, file + side)
      throw new Error(`${file} is not from this folder and could not be moved aside`, { cause })
    }
    moved(`${why} It is now ${path.basename(target)}, and a new one is started.`)
    secure(file)
  }

  /** Whether the user's own folder is there. */
  function settled() {
    const info = look(root)
    if (!info) return false
    if (!info.isDirectory() || !(recognized() || adopt())) {
      aside(info)
      return false
    }
    restrict(root, info)
    const ignore = file(IGNORE)
    if (!ignored(ignore)) writeFileSync(ignore, "*\n", { mode: 0o600 })
    return true
  }

  /** It appears with its id in it, so that no other process sees it without one. */
  function create() {
    const id = register()
    const next = `${root}.new-${id}`
    mkdirSync(next, { recursive: true, mode: 0o700 })
    writeFileSync(path.join(next, ID), id, { mode: 0o600 })
    writeFileSync(path.join(next, IGNORE), "*\n", { mode: 0o600 })
    try {
      renameSync(next, root)
    } catch (error) {
      rmSync(next, { recursive: true, force: true })
      rmSync(path.join(known, id), { force: true })
      // Another process was faster; whose it is, is asked again.
      if (!look(root)) throw error
    }
  }

  function prepare(name?: string) {
    for (let left = 3; !settled(); left--) {
      if (left === 0) throw new Error(`${root} cannot be made`)
      create()
    }
    if (name === undefined) return root
    const folder = file(name)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    return folder
  }

  function database(name: string) {
    prepare()
    for (const side of SIDES) file(name + side)
    const database = file(name)
    secure(database)
    return database
  }

  return {
    has: (name) => settled() && (name === undefined || look(file(name)) !== undefined),
    file,
    prepare,
    database,
    owned(name, use) {
      const file = database(name)
      const owner = readFileSync(path.join(root, ID), "utf8").trim()
      const note = path.join(known, owner)
      return alone(owner, () => {
        // A pull can bring only what SQLite keeps beside a database. One that git cannot tell of stays.
        if (["-journal", "-wal"].some((side) => look(file + side) && tracked(file + side))) databaseAside(file)
        const adopted = readFileSync(note, "utf8") === ADOPTED
        const result = use({ file, owner, adopted, aside: () => databaseAside(file) })
        if (adopted) writeFileSync(note, "")
        return result
      })
    },
  }
}

/** The same for a feature: it looks at the folder now and tells the user when it was moved aside. */
export const open = Effect.fnUntraced(function* (lean: Pick<Lean, "folders" | "settings">) {
  const gate = yield* LeanTrust.Current
  const context = yield* Effect.context()
  const folder = make(lean, (line) => {
    gate?.notice(line)
    Effect.runForkWith(context)(Effect.logWarning(line))
  })
  yield* Effect.sync(() => folder.has()).pipe(
    Effect.catchCause((cause) => Effect.logWarning("the .lean folder cannot be used", { cause })),
  )
  return folder
})

/** Whether an ignore file is there and says nothing but `*`. */
const ignored = (file: string) => look(file)?.isFile() === true && /^\*\r?\n?$/.test(readFileSync(file, "utf8"))

/** Whether the user ever allowed settings of this project; a yes to the programs of its repository is none. */
function approved(folders: Lean["folders"]) {
  try {
    const answers: Record<string, unknown> = JSON.parse(readFileSync(path.join(folders.data, "trust.json"), "utf8"))
    return [realpathSync(folders.project), realpathSync.native(folders.project)].some((project) => {
      const hashes = Object.hasOwn(answers, project) ? answers[project] : undefined
      return Array.isArray(hashes) && hashes.some((hash) => !String(hash).startsWith(LeanTrust.PROGRAMS))
    })
  } catch {
    return false
  }
}

/** Whether git has this file, or a file in this folder; nothing when git cannot say. */
function tracked(target: string): boolean | undefined {
  const parent = path.dirname(target)
  for (let folder = parent; !look(path.join(folder, ".git")); folder = path.dirname(folder))
    if (folder === path.dirname(folder)) return false
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => GIT_ENV.includes(name.toUpperCase())))
  // On another system the name may have been written in another case.
  const args = ["-C", parent, "-c", "core.fsmonitor=false", "ls-files", "-z", "--", `:(icase)${path.basename(target)}`]
  // Not started in the project, where Windows would look for a program of this name first.
  const cwd = path.dirname(process.execPath)
  const ran = spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: GIT_LIMIT_MS, windowsHide: true })
  return ran.status === 0 ? ran.stdout !== "" : undefined
}
