// The one gate: every check and then every test on one clean commit, then a record of what was proven.
//   bun script/gate.ts [--build] [--only=checks|tests|build]
// --build also compiles the tool for this system and runs its service. --only runs one part and writes no record.
// The record is .scratch/gate/<commit>.<platform>.json; it exists only after a complete run, and only "ok": true is proof.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs"
import { freemem, totalmem } from "node:os"
import { dirname, join } from "node:path"
import { cachedRipgrep, findRipgrep } from "./tools"

type Part = { name: string; ok: boolean; seconds: number; problems: string[]; result?: any }

const GB = 1024 ** 3
const root = join(import.meta.dir, "..")
const folder = join(root, ".scratch", "gate")
const started = Date.now()

function stop(problems: string[]): never {
  for (const problem of problems) console.error(problem)
  console.error("gate: stopped before any check")
  process.exit(2)
}

const flags = process.argv.slice(2)
const only = flags.find((flag) => flag.startsWith("--only="))?.slice("--only=".length)
const wrong = flags.filter((flag) => flag !== "--build" && !/^--only=(checks|tests|build)$/.test(flag))
if (wrong.length || flags.length > 1 + Number(!only && flags.includes("--build")))
  stop([`usage: bun script/gate.ts [--build] [--only=checks|tests|build], got: ${flags.join(" ")}`])
const wants = (name: string) => (only ? only === name : name !== "build" || flags.includes("--build"))

const git = (...args: string[]) => {
  const run = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" })
  if (run.exitCode) stop([`git ${args[0]} failed: ${run.stderr.toString().trim()}`])
  return run.stdout.toString().trimEnd()
}
const tree = () => git("status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean)
// Git reports a file with one of these marks as unchanged, whatever is on the disk.
const marked = () =>
  git("ls-files", "-v")
    .split("\n")
    .filter((line) => /^(S|[a-z]) /.test(line))
    .map((line) => `hidden from git status by skip-worktree or assume-unchanged: ${line.slice(2)}`)
// What installing, building and type checking leave behind; any other ignored file is missing in a fresh checkout.
const PRODUCED = /^(packages\/[^/]+\/)?(node_modules|dist|\.turbo|\.cache)\/$|^packages\/[^/]+\/tsconfig\.tsbuildinfo$/
const ignored = () =>
  git("ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--", "packages", "script")
    .split("\n")
    .filter((line) => line && !PRODUCED.test(line))
    .map((line) => `ignored by git, so the commit does not hold it: ${line}`)
const commit = git("rev-parse", "HEAD")
const record = join(folder, `${commit}.${process.platform}.json`)

const pinned = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).packageManager
const early: string[] = []
if (pinned !== `bun@${Bun.version}`) early.push(`this is bun@${Bun.version}, package.json pins ${pinned}`)
let ripgrep = ""
try {
  ripgrep = findRipgrep()
} catch (error) {
  early.push(error instanceof Error ? error.message : String(error))
}
if (!only) {
  early.push(...tree().map((line) => `not committed: ${line}`), ...marked(), ...ignored())
  // A hosted runner is empty and small, so these two limits are for a PC that does other work as well.
  const disk = statfsSync(root)
  if (!process.env.CI && disk.bavail * disk.bsize < 25 * GB) early.push("less than 25 GB of disk is free")
  if (!process.env.CI && freemem() < 4 * GB) early.push("less than 4 GB of memory is free")
}
mkdirSync(folder, { recursive: true })
// An older record of this commit must not outlive a run that ends red or dies.
if (!only) rmSync(record, { force: true })
if (early.length) stop(early)

// Settings of the caller that would change what is built or tested.
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !/^((VAXON|VAXON|BUN_COMPILE|BUN_CONFIG)_|(BUN|NODE)_OPTIONS$)/i.test(name),
  ),
)

async function lines(stream: ReadableStream<Uint8Array>, label: string) {
  const decoder = new TextDecoder()
  let rest = ""
  for await (const chunk of stream) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split(/\r?\n/)
    rest = parts.pop() ?? ""
    for (const line of parts) console.log(`${label} | ${line}`)
  }
  if (rest) console.log(`${label} | ${rest}`)
}

async function command(label: string, args: string[], cwd = root, env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd,
    env: { ...inherited, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  await Promise.all([lines(child.stdout, label), lines(child.stderr, label)])
  return child.exited
}

/** Runs a script that reports through a result file. The exit code alone is no proof: the file must exist and fit. */
async function reported(name: string, script: string, faults: (result: any) => string[]): Promise<Part> {
  const start = Date.now()
  const file = join(folder, `${name}.json`)
  rmSync(file, { force: true })
  const code = await command(name, [script], root, { VAXON_GATE_OUT: file })
  const seconds = Math.round((Date.now() - start) / 1000)
  let result: any
  try {
    result = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return { name, ok: false, seconds, problems: [`${name}: ended with exit code ${code} and no result`] }
  }
  const problems = [
    ...(code ? [`${name}: exit code ${code}`] : []),
    ...(result.ok === true ? [] : [`${name}: the result is not ok`]),
    ...(result.commit === commit ? [] : [`${name}: the result is for commit ${result.commit}, not ${commit}`]),
    ...faults(result),
  ]
  return { name, ok: !problems.length, seconds, problems, result }
}

const checks = () =>
  reported("checks", "script/checks.ts", (result) => [
    ...(result.checks?.length ? [] : ["checks: none ran"]),
    ...(result.checks ?? []).filter((check: any) => !check.ok).map((check: any) => `checks: ${check.name}`),
  ])

const tests = () =>
  reported("tests", "script/test-all.ts", (result) => [
    ...(result.tests > 0 ? [] : ["tests: none ran"]),
    ...(result.files === result.filesFound ? [] : [`tests: ${result.files} of ${result.filesFound} files ran`]),
    ...(result.failures ?? []).map((item: any) => `tests: ${item.file}:${item.line} ${item.name}`),
    ...(result.problems ?? []).map((problem: string) => `tests: ${problem}`),
  ])

async function build(): Promise<Part> {
  const start = Date.now()
  const cli = join(root, "packages", "cli")
  // The build downloads ripgrep unless its own folder holds the pinned one.
  const cached = cachedRipgrep()
  if (cached && !existsSync(cached)) {
    mkdirSync(dirname(cached), { recursive: true })
    copyFileSync(ripgrep, cached)
  }
  const compiled = await command(
    "build",
    ["run", "script/build.ts", "--single", "--skip-install", "--skip-web-ui"],
    cli,
  )
  const smoke = compiled ? undefined : await command("build", ["run", "script/service-smoke.ts", "--skip-web-ui"], cli)
  const problems = [
    ...(compiled ? [`build: the tool does not compile, exit code ${compiled}`] : []),
    ...(smoke ? [`build: the compiled tool does not start and serve, exit code ${smoke}`] : []),
  ]
  return { name: "build", ok: !problems.length, seconds: Math.round((Date.now() - start) / 1000), problems }
}

let lowest = freemem()
const sampler = setInterval(() => (lowest = Math.min(lowest, freemem())), 1000)
const parts: Part[] = []
// One after the other: side by side they use up the memory of a PC, and tests that start the whole tool run into their time limit.
if (wants("checks")) parts.push(await checks())
if (wants("tests")) parts.push(await tests())
// The build comes last: it needs most of the memory for itself.
if (wants("build")) parts.push(await build())
clearInterval(sampler)

const problems = parts.flatMap((part) => part.problems)
if (git("rev-parse", "HEAD") !== commit) problems.push("another commit was checked out during the run")
if (!only) problems.push(...[...tree(), ...marked()].map((line) => `the run changed the tree: ${line}`))
const seconds = Math.round((Date.now() - started) / 1000)
const result = parts.find((part) => part.name === "tests")?.result

console.log("")
// Printed for the person who reads the result: a record lowered on purpose is allowed and never silent.
if (!only && (await command("compared with main", ["script/record-changes.ts"])))
  problems.push("record-changes: could not compare the records with main")
const ok = !problems.length
for (const problem of problems) console.log(problem)
if (result) {
  console.log("package | files | passed | skipped | failed")
  for (const [name, item] of Object.entries<any>(result.packages ?? {}))
    console.log(
      `${name} | ${item.files} | ${item.tests - item.skipped - item.failed} | ${item.skipped} | ${item.failed}`,
    )
}
if (!only) {
  const { files, tests: count, skipped, failed, packages } = result ?? {}
  writeFileSync(
    record,
    `${JSON.stringify(
      {
        ok,
        commit,
        clean: true,
        platform: process.platform,
        bun: Bun.version,
        date: new Date(started).toISOString(),
        seconds,
        files,
        tests: count,
        // Tests this system cannot run; another system has to prove them.
        skipped,
        failed,
        packages,
        checks: parts.find((part) => part.name === "checks")?.result?.checks,
        build: wants("build") ? parts.some((part) => part.name === "build" && part.ok) : null,
        parts: parts.map((part) => ({ name: part.name, ok: part.ok, seconds: part.seconds })),
        peakMemory: totalmem() - lowest,
        lowestFreeMemory: lowest,
        problems,
      },
      null,
      2,
    )}\n`,
  )
}
console.log(
  `gate ${ok ? "passed" : "FAILED"}: ${commit.slice(0, 10)} on ${process.platform}, ` +
    `${parts.map((part) => `${part.name} ${part.ok ? "ok" : "red"} ${part.seconds}s`).join(", ")}, ${seconds}s in all` +
    `${result ? `, ${result.skipped} tests skipped on this system` : ""}, ` +
    `lowest free memory ${(lowest / GB).toFixed(1)} GB${only ? "" : `, record .scratch/gate/${commit}.${process.platform}.json`}`,
)
process.exit(ok ? 0 : 1)
