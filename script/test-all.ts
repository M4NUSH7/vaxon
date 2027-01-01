// Runs the tests of every package side by side, each process with folders of its own, and proves that every file ran.
//   bun script/test-all.ts [package | path of a test file ...] [--shard=i/n] [--jobs=n] [--stress=<test file>] [--record]
// --stress runs one file 5 times in random order. --record writes test-skips.json and test-timings.json from this run.
// With VAXON_GATE_OUT set, the result is also written there as JSON.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, freemem, homedir } from "node:os"
import { delimiter, dirname, join, parse, relative } from "node:path"
import {
  cleanEnvironment,
  estimator,
  findPackages,
  folders,
  missingTests,
  parseReport,
  pathOf,
  plan,
  shard,
  strayTests,
  summarize,
  type Part,
  type Skips,
} from "./test-plan"
import { findRipgrep } from "./tools"

const MEMORY_FLOOR = 4 * 1024 ** 3
// Ends a process that hangs after its tests; each test keeps the limit of its own package.
const HANG_MS = 15 * 60_000

const root = join(import.meta.dir, "..")
const skipsFile = join(import.meta.dir, "test-skips.json")
const timingsFile = join(import.meta.dir, "test-timings.json")
const started = Date.now()

function stop(message: string): never {
  console.error(message)
  process.exit(2)
}

const options = { index: 1, count: 1, jobs: 0, stress: "", record: false }
const named: string[] = []
for (const argument of process.argv.slice(2)) {
  const [, flag, value = ""] = argument.match(/^--([a-z]+)(?:=(.*))?$/) ?? []
  const [index = 0, count = 0] = /^\d+\/\d+$/.test(value) ? value.split("/").map(Number) : []
  if (!argument.startsWith("-")) named.push(argument.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, ""))
  else if (flag === "shard" && index >= 1 && index <= count) [options.index, options.count] = [index, count]
  else if (flag === "jobs" && Number(value) >= 1) options.jobs = Math.floor(Number(value))
  else if (flag === "stress" && value) options.stress = value.replaceAll("\\", "/").replace(/^\.\//, "")
  else if (argument === "--record") options.record = true
  else stop(`unknown or incomplete argument: ${argument}`)
}
if (options.stress) named.push(options.stress)
if (options.stress && (named.length > 1 || options.count > 1 || options.record))
  stop("--stress takes one test file and no other choice")

const everything = findPackages(root)
const orphans = everything.filter((item) => !item.script)
if (orphans.length)
  stop(orphans.map((item) => `packages/${item.name} has test files but no "test" script: add one`).join("\n"))
const stray = strayTests(root, everything)
if (stray.length) stop(stray.map((file) => `${file} is never run: move it to a normal folder of a package`).join("\n"))
const wanted = (name: string, file: string) =>
  !named.length || named.some((entry) => [name, `packages/${name}`, pathOf(name, file)].includes(entry))
const unknown = named.filter(
  (entry) =>
    !everything.some(
      (item) =>
        entry === item.name ||
        entry === `packages/${item.name}` ||
        item.files.some((file) => entry === pathOf(item.name, file)),
    ),
)
if (unknown.length) stop(`no tests found for: ${unknown.join(", ")}`)
const selected = everything
  .map((item) => ({ ...item, files: item.files.filter((file) => wanted(item.name, file)) }))
  .filter((item) => item.files.length)

const read = <T>(file: string, empty: T): T => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : empty)
const timings = read<Record<string, number>>(timingsFile, {})
const skips = read<Record<string, Skips>>(skipsFile, {})
const cost = estimator(everything, timings)
// Outside CI a missing recording is made by a live request, so files that use recordings run with CI set.
const replays = (name: string, file: string) =>
  name === "ai" ||
  (name !== "http-recorder" && readFileSync(join(root, "packages", name, file), "utf8").includes("/http-recorder"))
const mine = shard(selected, cost, options.index, options.count)
const parts = plan(everything, mine, cost, replays)
// This file writes a machine-wide Windows policy when CI is set, so its second run is for a disposable runner only.
const policy = "test/config/config.test.ts"
if (process.platform === "win32" && process.env.CI && process.env.GITHUB_ACTIONS === "true")
  if (mine.some((item) => item.name === "core" && item.files.includes(policy)))
    parts.push({ package: "core", label: "core-policy", files: [policy], ci: true, slots: 1, cost: 0 })
if (!parts.length) stop("no test file was selected")

let ripgrep: string
try {
  ripgrep = findRipgrep()
} catch (error) {
  stop(error instanceof Error ? error.message : String(error))
}

// The search for settings climbs from the temp folder, so the folders of a run stay out of the user's profile.
const base = process.platform === "win32" ? join(parse(homedir()).root, "vaxon-test") : join("/tmp", "vaxon-test")
mkdirSync(base, { recursive: true })
for (let folder = base; ; folder = dirname(folder)) {
  const found = readdirSync(folder).find((name) =>
    /^(\.(git|agents|claude|vaxon|vaxon)|(agents|claude)\.md)$/i.test(name),
  )
  if (found) stop(`${join(folder, found)} would be read by the tests: move it away`)
  if (folder === dirname(folder)) break
}
const home = mkdtempSync(join(base, "r"))
const logs = join(root, ".scratch", "test-runs", new Date(started).toISOString().replace(/[:.]/g, "-"))
mkdirSync(logs, { recursive: true })

const git = (...args: string[]) => {
  const run = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" })
  if (run.exitCode) stop(`git ${args[0]} failed: ${run.stderr.toString().trim()}`)
  return run.stdout.toString().trim()
}
const tree = () => git("status", "--porcelain", "--untracked-files=all", "--", "packages").split("\n").filter(Boolean)
const commit = git("rev-parse", "HEAD")
const before = tree()

const running = new Set<Bun.Subprocess>()
function kill(child: Bun.Subprocess) {
  if (process.platform === "win32")
    Bun.spawnSync(["taskkill", "/T", "/F", "/PID", String(child.pid)], { stdout: "ignore", stderr: "ignore" })
  else child.kill("SIGKILL")
}
function clean() {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {
    console.error(`could not remove ${home}`)
  }
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    running.forEach(kill)
    clean()
    process.exit(130)
  })

const inherited = cleanEnvironment(process.env)
async function run(part: Part, index: number) {
  const own = folders(join(home, String(index)))
  Object.values(own).forEach((folder) => mkdirSync(folder, { recursive: true }))
  const xml = join(logs, `${part.label}.xml`)
  const log = join(logs, `${part.label}.log`)
  const start = Date.now()
  const child = Bun.spawn(
    [
      process.execPath,
      "run",
      "test",
      ...part.files.map((file) => `./${file}`),
      "--reporter=junit",
      `--reporter-outfile=${xml}`,
      ...(options.stress ? ["--rerun-each=5", "--randomize"] : []),
    ],
    {
      cwd: join(root, "packages", part.package),
      env: {
        ...inherited,
        ...own,
        PATH: [dirname(process.execPath), dirname(ripgrep), process.env.PATH].join(delimiter),
        ...(part.ci ? { CI: "true" } : {}),
      },
      stdin: "ignore",
      stdout: Bun.file(log),
      stderr: Bun.file(`${log}.err`),
    },
  )
  running.add(child)
  let hung = false
  const timer = setTimeout(() => {
    hung = true
    kill(child)
  }, HANG_MS)
  const code = await child.exited
  clearTimeout(timer)
  running.delete(child)
  const output = [log, `${log}.err`].map((file) => (existsSync(file) ? readFileSync(file, "utf8") : "")).join("\n")
  writeFileSync(log, output)
  rmSync(`${log}.err`, { force: true })

  const report = parseReport(existsSync(xml) ? readFileSync(xml, "utf8") : "")
  const cases = report.cases.map((item) => ({ ...item, file: pathOf(part.package, item.file) }))
  const planned = part.files.map((file) => pathOf(part.package, file))
  const ran = new Set(cases.map((item) => item.file))
  const silent = planned.filter((file) => !ran.has(file))
  const failures = cases.filter((item) => item.failure !== undefined)
  const problems = [
    ...(silent.length > 5
      ? [`${part.label}: no test ran in ${silent.length} of ${planned.length} files, first ${silent[0]}`]
      : silent.map((file) => `${file}: no test of this file ran`)),
    ...[...ran].filter((file) => !planned.includes(file)).map((file) => `${file}: ran and was not planned`),
    ...(hung ? [`${part.label}: stopped after ${HANG_MS / 60_000} minutes without an end`] : []),
  ]
  if (code && !failures.length) {
    const plain = Bun.stripANSI(output).split("\n")
    const errors = plain.flatMap((line, at) =>
      line.startsWith("# Unhandled error") ? plain.slice(at + 2, at + 4) : [],
    )
    problems.push(`${part.label}: exit code ${code} and no failing test`, ...errors.map((line) => `  ${line.trim()}`))
  }
  const red = !!code || !!failures.length || !!problems.length
  const seconds = (Date.now() - start) / 1000
  console.log(
    `${red ? "FAILED" : "passed"} ${part.label} ${seconds.toFixed(0)}s, ${ran.size} files, ${cases.length} tests`,
  )
  for (const item of failures) console.log(`  ${item.file}:${item.line} ${item.name}\n    ${item.failure}`)
  for (const problem of problems) console.log(`  ${problem}`)
  if (red) {
    const files = new Set([...failures.map((item) => item.file), ...(silent.length > 5 ? [part.package] : silent)])
    for (const file of files) console.log(`  again: bun script/test-all.ts ${options.stress ? "--stress=" : ""}${file}`)
    console.log(`  log: ${relative(root, log).replaceAll("\\", "/")}`)
  }
  const times = [...report.seconds].map(([file, time]) => [pathOf(part.package, file), time] as const)
  return { part, code, red, seconds, cases, failures, problems, times }
}

const jobs = options.jobs || Math.max(2, Math.min(6, Math.floor(availableParallelism() / 2)))
const waiting = parts.map((part, index) => ({ part, index }))
const results: Awaited<ReturnType<typeof run>>[] = []
const active = new Map<number, Promise<void>>()
let used = 0
// [lean] the tests of lean start the whole tool: on a small machine two such processes slow each other past their time limits
const crowded = (part: Part) => jobs <= 2 && part.package === "lean" && tools > 0
let tools = 0
let lowest = freemem()
while (waiting.length || active.size) {
  lowest = Math.min(lowest, freemem())
  // One process may always run, so little memory slows the run down and never blocks it.
  const next = waiting.findIndex(
    ({ part }) => !active.size || (used + part.slots <= jobs && !crowded(part) && freemem() > MEMORY_FLOOR),
  )
  for (const { part, index } of next >= 0 ? waiting.splice(next, 1) : []) {
    used += part.slots
    if (part.package === "lean") tools++
    active.set(
      index,
      run(part, index).then((result) => {
        results.push(result)
        used -= part.slots
        if (part.package === "lean") tools--
        active.delete(index)
      }),
    )
  }
  // The pause lets a new process take its memory before the next one is judged.
  await Promise.race([...active.values(), Bun.sleep(next >= 0 ? 100 : 1000)])
}
clean()

const cases = results.flatMap((result) => result.cases)
const policyRun = results.find((result) => result.part.label === "core-policy")
// Tests that the second run of the policy file covers do not count twice.
const seen = summarize(results.filter((result) => result !== policyRun).flatMap((result) => result.cases))
const problems: string[] = []
// Without shards this is the list from the disk, so a fault in the division cannot hide a file.
const found = (options.count === 1 ? selected : mine).flatMap((item) =>
  item.files.map((file) => pathOf(item.name, file)),
)
const ran = new Set(cases.map((item) => item.file))
const absent = found.filter((file) => !ran.has(file))
if (absent.length || ran.size !== found.length)
  problems.push(`${found.length} files were found and ${ran.size} ran; not run: ${absent.slice(0, 5).join(", ")}`)
const changed = tree().filter((line) => !before.includes(line))
problems.push(...changed.map((line) => `the tests changed the working tree: ${line}`))
const recorded = skips[process.platform]
if (options.record) {
  const exists = new Set(everything.flatMap((item) => item.files.map((file) => pathOf(item.name, file))))
  const sorted = <T>(value: Record<string, T>) =>
    Object.fromEntries(
      Object.entries(value)
        .filter(([file]) => exists.has(file))
        .sort(([a], [b]) => (a < b ? -1 : 1)),
    )
  const times = Object.fromEntries(
    results.flatMap((result) => result.times.map(([file, time]) => [file, Number(time.toFixed(2))])),
  )
  const next = { ...skips, [process.platform]: sorted({ ...recorded, ...seen }) }
  writeFileSync(skipsFile, `${JSON.stringify(next, null, 2)}\n`)
  writeFileSync(timingsFile, `${JSON.stringify(sorted({ ...timings, ...times }), null, 2)}\n`)
} else if (!options.stress) {
  if (!recorded) problems.push(`test-skips.json has no record for ${process.platform}`)
  else {
    const less = missingTests(seen, recorded)
    const onDisk = new Set(everything.flatMap((item) => item.files.map((file) => pathOf(item.name, file))))
    if (!named.length)
      less.push(
        ...Object.keys(recorded)
          .filter((file) => !onDisk.has(file))
          .map((file) => `${file}: in the record and not on disk`),
      )
    if (less.length) less.push("if this is meant, run again with --record and commit script/test-skips.json")
    problems.push(...less)
  }
  if (problems.length)
    writeFileSync(join(logs, "test-skips.json"), `${JSON.stringify({ [process.platform]: seen }, null, 2)}\n`)
}
const failed = cases.filter((item) => item.failure !== undefined).length
const skipped = cases.filter((item) => item.skipped).length
const ok = !problems.length && results.every((result) => !result.red)
const seconds = (Date.now() - started) / 1000
for (const problem of problems) console.log(problem)
console.log(
  `${ok ? "passed" : "FAILED"}: ${ran.size} of ${found.length} files, ${cases.length} tests, ` +
    `${cases.length - skipped - failed} passed, ${skipped} skipped, ${failed} failed, ${seconds.toFixed(0)}s, ` +
    `lowest free memory ${(lowest / 1024 ** 3).toFixed(1)} GB, logs in ${relative(root, logs).replaceAll("\\", "/")}`,
)
if (process.env.VAXON_GATE_OUT)
  writeFileSync(
    process.env.VAXON_GATE_OUT,
    `${JSON.stringify(
      {
        ok,
        commit,
        platform: process.platform,
        files: ran.size,
        filesFound: found.length,
        tests: cases.length,
        skipped,
        failed,
        seconds,
        lowestFreeMemory: lowest,
        packages: Object.fromEntries(
          [...Map.groupBy(cases, (item) => item.file.split("/")[1]!)].sort().map(([name, items]) => [
            name,
            {
              files: new Set(items.map((item) => item.file)).size,
              tests: items.length,
              skipped: items.filter((item) => item.skipped).length,
              failed: items.filter((item) => item.failure !== undefined).length,
            },
          ]),
        ),
        failures: results.flatMap((result) =>
          result.failures.map((item) => ({ file: item.file, line: item.line, name: item.name })),
        ),
        problems: [...results.flatMap((result) => result.problems), ...problems],
        parts: results.map((result) => ({ name: result.part.label, code: result.code, seconds: result.seconds })),
      },
      null,
      1,
    )}\n`,
  )
process.exit(ok ? 0 : 1)
