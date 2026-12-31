// Prints every place where this commit asks less than main: fewer tests, new skips, new exceptions, more type errors.
// It never fails for them. A person decides whether they were meant.
// Usage: bun script/record-changes.ts [--root=<dir>]
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

const root = path.resolve(
  process.argv.find((arg) => arg.startsWith("--root="))?.slice("--root=".length) ?? path.join(import.meta.dir, ".."),
)
const git = (...args: string[]) => {
  const run = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "ignore" })
  return run.exitCode ? undefined : run.stdout.toString()
}

type Skips = Record<string, number | { tests: number; skipped: string[] }>
const tests = (value: Skips[string] = 0) => (typeof value === "number" ? { tests: value, skipped: [] } : value)
const counts = (names: string[]) =>
  names.reduce((all, name) => all.set(name, (all.get(name) ?? 0) + 1), new Map<string, number>())

// On main itself the last commit is compared with the one before it.
const head = git("rev-parse", "HEAD")?.trim()
const main = ["main", "origin/main"].find((name) => git("rev-parse", "--verify", "--quiet", name))
const base = main && (git("rev-parse", main)?.trim() === head ? "HEAD^" : git("merge-base", "HEAD", main)?.trim())

const notes: string[] = []
/** The record in main and here, or nothing when main has none yet. */
function both<T>(file: string): { old: T; now: T } | undefined {
  const old = base && git("show", `${base}:${file}`)
  if (!old) return void notes.push(`${file}: nothing in main to compare with`)
  const here = path.join(root, file)
  if (!existsSync(here)) return void notes.push(`${file}: removed`)
  return { old: JSON.parse(old), now: JSON.parse(readFileSync(here, "utf8")) }
}

const skips = both<Record<string, Skips>>("script/test-skips.json")
for (const platform of new Set([...Object.keys(skips?.old ?? {}), ...Object.keys(skips?.now ?? {})])) {
  const [old = {}, now = {}] = [skips?.old[platform], skips?.now[platform]]
  for (const file of new Set([...Object.keys(old), ...Object.keys(now)])) {
    const [before, after] = [tests(old[file]), tests(now[file])]
    if (after.tests < before.tests) notes.push(`${platform} ${file}: ${after.tests} tests, main has ${before.tests}`)
    const known = counts(before.skipped)
    for (const [name, count] of counts(after.skipped))
      if (count > (known.get(name) ?? 0)) notes.push(`${platform} ${file}: newly skipped: ${name}`)
  }
}

type Exception = { rule: string; file: string; at: string; value?: string }
const line = (item: Exception) => `${item.rule} in ${item.file}: "${item.at}"${item.value ? ` (${item.value})` : ""}`
const allowed = both<Exception[]>("script/honesty-allowed.json")
const known = counts(allowed?.old.map(line) ?? [])
for (const [item, count] of counts(allowed?.now.map(line) ?? []))
  if (count > (known.get(item) ?? 0)) notes.push(`new exception: ${item}`)

const errors = both<Record<string, Record<string, number>>>("script/type-errors.json")
for (const [file, codes] of Object.entries(errors?.now ?? {}))
  for (const [code, count] of Object.entries(codes))
    if (count > (errors?.old[file]?.[code] ?? 0)) notes.push(`more type errors allowed: ${file} ${code} ${count}`)

for (const note of notes) console.log(note)
console.log(notes.length ? `${notes.length} lines above need a look` : "no record asks less than main")
