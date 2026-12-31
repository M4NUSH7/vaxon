export * as LeanMemoryProgress from "./progress.js"

import path from "node:path"
import { Effect, Option } from "effect"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { FSUtil } from "@vaxon/util/fs-util"
import type { Lean } from "../../lean.js"
import type { Line, Of } from "../../lines.js"
import { hasSecret, redact } from "../../secrets.js"
import type { Proposal } from "../../services.js"
import { LeanMemoryMark } from "../store/mark.js"
import { holds, MAX_TEXT, passed, texts } from "./rule.js"

/** Commands of git, one after the other, up to `git commit`. */
const COMMIT =
  /^\s*git(?:\s[^\n;&|]*(?:&&|[;\n])\s*git)*(?:\s+-[Cc]\s+(?:"[^"]*"|'[^']*'|[^\s"']+)|\s+-(?![Cc]\s)[^\s;&|]+)*\s+commit(?=[\s;&|]|$)/
/** One `cd` before the commands of git. A folder that the shell would still change does not fit. */
const CD = /^\s*cd[ \t]+("[^"$`%\n]*"|'[^'$`%\n]*'|[^\s"'$`%~*?[{()<>;&|]+)[ \t]*(?:&&|;|\n)/
/** What git prints for a new commit: `[branch 1a2b3c4] subject`. */
const PRINTED = /^\[[^\]\n]+ ([0-9a-f]{7,40})\] (.+)$/gm

/** A commit of more files says little about each of them. */
const MAX_FILES = 20

/** The command of a shell call; the log keeps its input as JSON. */
function command(input: string) {
  try {
    const value = JSON.parse(input)?.command
    return typeof value === "string" ? value : ""
  } catch {
    return input
  }
}

/** Whether a path, seen from a folder above it, leaves that folder. */
const leaves = (name: string) => name === ".." || name.startsWith(`..${path.sep}`)

/** The command after its `cd`s and where they lead; nothing when they surely or possibly leave the project. */
function entered(command: string) {
  let rest = command
  let folder = ""
  for (let match = CD.exec(rest); match; match = CD.exec(rest)) {
    const name = FSUtil.windowsPath(match[1]!.replace(/^["']|["']$/g, ""))
    // Only Windows reads a backslash as a part of a path.
    if (!name || name.startsWith("-") || (process.platform !== "win32" && name.includes("\\"))) return undefined
    folder = path.isAbsolute(name) ? path.normalize(name) : path.join(folder, name)
    rest = rest.slice(match[0].length)
  }
  // Where the project is, `named` knows: an absolute folder is judged there.
  return leaves(folder) ? undefined : { rest, ...(path.isAbsolute(folder) ? { folder } : {}) }
}

const cut = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length - 3).trimEnd()}...` : text

/** A proposal of the script; `folder` is where an absolute `cd` led before the commit. */
export type Found = Proposal & { readonly folder?: string }

/** Finished work, read from commits and passed checks without a model. `all` is the session so far, `fresh` the new part. */
export function progress(session: string, all: readonly Line[], fresh: readonly Line[]): readonly Found[] {
  const base = { category: "progress", why: "", scope: "project", trust: "script", session, tags: [] } as const
  const commits = fresh.flatMap((line) => {
    if (line.kind !== "tool" || line.name !== "shell" || line.status !== "ok" || (line.exit ?? 0) !== 0) return []
    const run = entered(command(line.input))
    if (!run || !COMMIT.test(run.rest)) return []
    return [...(texts(line).output ?? "").matchAll(PRINTED)].map((match) => ({
      ...base,
      text: cut(`Committed: ${match[2]!.trim()}`, MAX_TEXT),
      events: [line.id],
      quote: match[0].trim(),
      files: [],
      commit: match[1]!,
      validFrom: line.at,
      ...(run.folder === undefined ? {} : { folder: run.folder }),
    }))
  })
  const tasks = new Set(fresh.flatMap((line) => (line.kind === "check" ? [line.task] : [])))
  return [...commits, ...[...tasks].flatMap((task) => checked(all, task).map((item) => ({ ...base, ...item })))].filter(
    (proposal) => all.some((line) => line.id === proposal.events[0] && holds(line, proposal.quote)),
  )
}

/** A task counts as checked when the last run of each of its checks passed, after its last change. */
function checked(all: readonly Line[], task: number) {
  const mine = all.filter((line) => line.task === task)
  const runs = mine.filter((line): line is Of<"check"> => line.kind === "check")
  const last = [...new Map(runs.map((line) => [line.command, line])).values()]
  const asked = mine.find((line) => line.kind === "user")
  if (!asked || !last.length || !last.every((line) => passed(line) && line.afterLastChange)) return []
  const request = (texts(asked).text ?? "").replace(/\s+/g, " ").trim()
  const commands = cut(last.map((line) => texts(line).command).join(", "), MAX_TEXT / 2)
  return [
    {
      text: cut(`Checks passed (${commands}) for: ${request}`, MAX_TEXT),
      events: [...last.map((line) => line.id), asked.id],
      quote: texts(last[0]!).command ?? "",
      files: [],
      validFrom: last.at(-1)!.at,
    },
  ]
}

// [SOT:policy:fact-commit-known] a commit is what git says about its hash; the text that a command printed proves nothing
/** The proposal with the subject and the files that git has for its commit; without a source, so refused, when git does not know it. */
export const named = Effect.fn("LeanMemoryProgress.named")(function* (
  lean: Pick<Lean, "folders" | "environment">,
  spawner: ChildProcessSpawner["Service"],
  found: Found,
) {
  const { folder, ...proposal } = found
  if (folder !== undefined) {
    const name = path.relative(lean.folders.project, folder)
    if (leaves(name) || path.isAbsolute(name)) return { ...proposal, events: [] }
  }
  if (!proposal.commit) return proposal
  const ask = (args: readonly string[]) =>
    LeanMemoryMark.git(lean, spawner, args).pipe(
      Effect.timeoutOption(LeanMemoryMark.LIMIT_MS),
      Effect.map(Option.getOrUndefined),
    )
  const show = ["show", "-s", "--no-show-signature", "--format=%s", `${proposal.commit}^{commit}`, "--"]
  const subject = redact((yield* ask(show)) ?? "").trim()
  if (!subject) return { ...proposal, events: [] }
  // The printed line may hold other words around a known hash, so only the hash is quoted.
  const known = { ...proposal, text: cut(`Committed: ${subject}`, MAX_TEXT), quote: proposal.commit }
  // A removed file is in no commit to compare with, so it is left out.
  const args = ["diff-tree", "--root", "-r", "-z", "--no-commit-id", "--name-only", "--diff-filter=d", "--relative"]
  const files = ((yield* ask([...args, proposal.commit, "--"])) ?? "").split("\0").filter(Boolean)
  // The store refuses a fact that names a secret, and the commit is worth more than its files.
  return files.length > MAX_FILES || files.some((file) => hasSecret(file)) ? known : { ...known, files }
})
