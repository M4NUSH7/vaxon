export * as ChecksFiles from "./files.js"

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, readdir, readFile, stat } from "node:fs/promises"
import path from "node:path"
import { ChecksTests } from "./tests.js"

export interface File {
  readonly size: number
  readonly mtime: number
  readonly hash: string
  /** Kept for test files only, to see whether one was weakened. */
  readonly text?: string
}

/** The files of a project by relative path, with `/` on every system. */
export type Snapshot = ReadonlyMap<string, File>

const SKIPPED = new Set([".git", ".hg", ".svn", ".jj", ".lean", "node_modules"])
/** Above this size a file is compared by size and time only. */
const HASHED = 20_000_000
const AT_ONCE = 64

/** Reads the project as it is now; `earlier` saves reading files whose size and time did not change. */
export async function take(root: string, env: NodeJS.ProcessEnv, earlier: Snapshot = new Map()): Promise<Snapshot> {
  const names = await list(root, "", env)
  const found = new Map<string, File>()
  for (let index = 0; index < names.length; ) {
    const batch = names.slice(index, index + AT_ONCE)
    index += batch.length
    const folders: string[] = []
    await Promise.all(
      batch.map(async (name) => {
        const file = await read(path.join(root, name), name, earlier.get(name))
        if (file === "folder") folders.push(name.replace(/\/$/, ""))
        else if (file) found.set(name, file)
      }),
    )
    // Git names a submodule or a nested repository as one entry; what is in it joins the end of the list.
    for (const folder of folders) for (const name of await list(root, folder, env)) names.push(name)
  }
  return found
}

/** Paths that were added, removed or changed. */
export const changed = (before: Snapshot, after: Snapshot): readonly string[] =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((name) => before.get(name)?.hash !== after.get(name)?.hash)
    .toSorted()

/** The files below a folder of the project, by their paths in the project. */
async function list(root: string, folder: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const names = await tracked(path.join(root, folder), env)
  if (!names) return walk(root, folder)
  return folder ? names.map((name) => `${folder}/${name}`) : names
}

/** What git knows and does not ignore; nothing outside a git repository. */
function tracked(root: string, env: NodeJS.ProcessEnv): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: root, env, maxBuffer: 256 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        const names = stdout.split("\0")
        // "./" is the folder itself: a submodule that is not checked out, answered for by the repository around it.
        if (error || names.includes("./")) return resolve(undefined)
        resolve(names.filter((name) => name && !name.split("/").some((part) => SKIPPED.has(part))))
      },
    )
  })
}

async function walk(root: string, folder: string): Promise<string[]> {
  const entries = await readdir(path.join(root, folder), { withFileTypes: true }).catch(() => [])
  const found = await Promise.all(
    entries.map((entry) => {
      const name = folder ? `${folder}/${entry.name}` : entry.name
      if (entry.isFile()) return [name]
      return entry.isDirectory() && !SKIPPED.has(entry.name) ? walk(root, name) : []
    }),
  )
  return found.flat()
}

async function read(file: string, name: string, earlier?: File): Promise<File | "folder" | undefined> {
  const info = await stat(file).catch(() => undefined)
  // A link to a folder is not followed, so the list always ends.
  if (info?.isDirectory()) return (await lstat(file).catch(() => undefined))?.isDirectory() ? "folder" : undefined
  if (!info?.isFile()) return
  const { size, mtimeMs: mtime } = info
  if (earlier && earlier.size === size && earlier.mtime === mtime) return earlier
  if (size > HASHED) return { size, mtime, hash: `${size}:${mtime}` }
  const content = await readFile(file).catch(() => undefined)
  if (!content) return
  return {
    size,
    mtime,
    hash: createHash("sha1").update(content).digest("hex"),
    ...(ChecksTests.isTest(name) ? { text: content.toString("utf8") } : {}),
  }
}
