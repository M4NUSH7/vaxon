export * as LeanLogGit from "./git.js"

import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

/** A crafted repository can name any file, so nothing but a commit is taken from one. */
const commitOf = (text: string | undefined) => (text && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(text) ? text : undefined)

const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim() : undefined)

function find(directory: string): string | undefined {
  const dot = path.join(directory, ".git")
  if (existsSync(dot)) {
    if (statSync(dot).isDirectory()) return dot
    const named = read(dot)?.match(/^gitdir: (.+)$/m)?.[1]
    return named && path.resolve(directory, named)
  }
  const above = path.dirname(directory)
  return above === directory ? undefined : find(above)
}

/** Branch and commit of a project, read from its files so that no program is started. */
export function head(directory: string) {
  try {
    const git = find(directory)
    const text = git && read(path.join(git, "HEAD"))
    if (!git || !text) return
    const ref = text.match(/^ref: (.+)$/)?.[1]
    if (!ref) return commitOf(text) && { branch: "", commit: text }
    if (!ref.startsWith("refs/") || ref.includes("..")) return
    const shared = path.resolve(git, read(path.join(git, "commondir")) ?? ".")
    const packed = read(path.join(shared, "packed-refs"))
      ?.split("\n")
      .find((row) => row.trim().endsWith(` ${ref}`))
      ?.split(" ")[0]
    const commit = commitOf(read(path.join(git, ref)) ?? read(path.join(shared, ref)) ?? packed) ?? ""
    return { branch: ref.replace("refs/heads/", ""), commit }
  } catch {
    return
  }
}
