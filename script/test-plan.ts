// Finds the test files, divides them over processes and reads back what really ran.
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { leaksCredentials } from "../packages/core/test/fixture/credentials"

export type Package = { name: string; script: boolean; files: string[] }
export type Part = { package: string; label: string; files: string[]; ci: boolean; slots: number; cost: number }
export type Case = { file: string; name: string; line: number; skipped: boolean; failure?: string }
export type Report = { cases: Case[]; seconds: Map<string, number> }
/** Per file: the number of tests, or that number with the names of the tests that are skipped. */
export type Skips = Record<string, number | { tests: number; skipped: string[] }>

// Packages whose files are independent enough to be cut into several processes, with the largest number of them.
// [lean] in one process the tests of lean pass the stop of test-all.ts
const SPLIT: Record<string, number> = { core: 6, lean: 6, ai: 3, server: 2 }
// [lean] each starts git many times at once; side by side on a small machine both pass their time limits, so one process runs them in turn
const TOGETHER: Record<string, string[]> = { core: ["test/snapshot.test.ts", "test/vcs.test.ts"] }
// Packages whose own script starts this many workers.
const WORKERS: Record<string, number> = { cli: 2, tui: 2 }
// The same names that `bun test` recognises.
const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$/

function walk(directory: string, prefix = ""): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory())
      return entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")
        ? []
        : walk(join(directory, entry.name), `${prefix}${entry.name}/`)
    return TEST_FILE.test(entry.name) ? [`${prefix}${entry.name}`] : []
  })
}

/** Every folder under packages/ that has a test script or test files; paths are relative to the package. */
export function findPackages(root: string): Package[] {
  return readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const directory = join(root, "packages", entry.name)
      const manifest = join(directory, "package.json")
      return {
        name: entry.name,
        script: existsSync(manifest) && !!JSON.parse(readFileSync(manifest, "utf8")).scripts?.test,
        files: walk(directory).sort(),
      }
    })
    .filter((item) => item.script || item.files.length)
    .sort((a, b) => (a.name < b.name ? -1 : 1))
}

export const pathOf = (name: string, file: string) => `packages/${name}/${file}`

/** Test files of the repository that no package run would start: in a dot or dist folder, or outside packages/. */
export function strayTests(root: string, packages: Package[]) {
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root })
  if (!listed.success) throw new Error(`git ls-files failed: ${listed.stderr.toString().trim()}`)
  const found = new Set(packages.flatMap((item) => item.files.map((file) => pathOf(item.name, file))))
  return listed.stdout
    .toString()
    .split("\0")
    .filter((file) => TEST_FILE.test(file) && !found.has(file) && existsSync(join(root, file)))
}

const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]

/** Seconds for a file; one without a recorded time counts as the median of its package, or of all files. */
export function estimator(packages: Package[], timings: Record<string, number>) {
  const all = median(Object.values(timings)) ?? 1
  const known = new Map(
    packages.map((item) => [
      item.name,
      median(item.files.map((file) => timings[pathOf(item.name, file)]).filter((time) => time !== undefined)) ?? all,
    ]),
  )
  return (name: string, file: string) => timings[pathOf(name, file)] ?? known.get(name) ?? all
}

type Cost = (name: string, file: string) => number
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)

// Largest first into the emptiest bin; a tie goes to the bin with fewer items, so files of 0 s spread out too.
function balance<T>(items: { item: T; cost: number }[], count: number) {
  const bins = Array.from({ length: count }, () => ({ cost: 0, items: [] as T[] }))
  for (const { item, cost } of [...items].sort((a, b) => b.cost - a.cost)) {
    const bin = bins.reduce((best, next) =>
      next.cost < best.cost || (next.cost === best.cost && next.items.length < best.items.length) ? next : best,
    )
    bin.cost += cost
    bin.items.push(item)
  }
  return bins.map((bin) => bin.items)
}

/** The files one by one, with those of TOGETHER as one group that is never divided. */
function groups(name: string, files: string[]) {
  const joined = files.filter((file) => TOGETHER[name]?.includes(file))
  return [...(joined.length ? [joined] : []), ...files.filter((file) => !joined.includes(file)).map((file) => [file])]
}

/** The files of shard `index` (from 1) of `count`; a package that cannot be split goes to one shard as a whole. */
export function shard(packages: Package[], cost: Cost, index: number, count: number): Package[] {
  const units = packages.flatMap((item) => {
    const files = item.name in SPLIT ? groups(item.name, item.files) : [item.files]
    return files.map((group) => ({
      item: { name: item.name, files: group },
      cost: sum(group.map((file) => cost(item.name, file))) / (WORKERS[item.name] ?? 1),
    }))
  })
  const mine = balance(units, count)[index - 1] ?? []
  return packages
    .map((item) => ({ ...item, files: mine.flatMap((unit) => (unit.name === item.name ? unit.files : [])).sort() }))
    .filter((item) => item.files.length)
}

/** The processes for these packages, longest first. `replays` names files whose recorded traffic must not go live. */
export function plan(all: Package[], mine: Package[], cost: Cost, replays: (name: string, file: string) => boolean) {
  return mine
    .flatMap((item): Part[] => {
      const total = (files: string[]) => sum(files.map((file) => cost(item.name, file)))
      const whole = all.find((other) => other.name === item.name)!.files
      const part = (label: string, files: string[], ci: boolean): Part => {
        const slots = files.length > 1 ? (WORKERS[item.name] ?? 1) : 1
        return { package: item.name, label, files: files.sort(), ci, slots, cost: total(files) / slots }
      }
      const live = item.files.filter((file) => !replays(item.name, file))
      return [live, item.files.filter((file) => replays(item.name, file))].flatMap((files, group) => {
        const share = Math.ceil((SPLIT[item.name] ?? 1) * (total(files) / (total(whole) || 1)))
        const units = groups(item.name, files)
        const parts = balance(
          units.map((unit) => ({ item: unit, cost: total(unit) })),
          Math.max(1, Math.min(share, units.length)),
        )
          .map((bin) => bin.flat())
          .filter((bin) => bin.length)
        const label = group && live.length ? `${item.name}-replay` : item.name
        return parts.map((bin, index) => part(parts.length > 1 ? `${label}-${index + 1}` : label, bin, group === 1))
      })
    })
    .sort((a, b) => b.cost - a.cost)
}

/** The environment of the parent without its folders, credentials, CI and recording switches, or agent settings. */
export function cleanEnvironment(parent: Record<string, string | undefined>) {
  return Object.fromEntries(
    Object.entries(parent).filter(
      ([name]) =>
        !leaksCredentials(name) &&
        !/^(VAXON|VAXON|XDG|RECORD|GITHUB|GH|RUNNER|ACTIONS|CLAUDE|GIT)(_|$)|^RECORDED|^BUN_CONFIG_|^(CI|BUN_OPTIONS|NODE_OPTIONS|CLAUDECODE|AI_AGENT|AGENT|SSH_AUTH_SOCK|KUBECONFIG|NETRC|PATH)$|(KEY|_PAT|PASS|PASSPHRASE|DSN)$/i.test(
          name,
        ),
    ),
  )
}

/** Folders for one process, all inside `home`. */
export function folders(home: string) {
  const temporary = join(home, "tmp")
  return {
    HOME: home,
    USERPROFILE: home,
    TEMP: temporary,
    TMP: temporary,
    TMPDIR: temporary,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    ...(process.platform === "win32" ? { APPDATA: join(home, "AppData", "Roaming") } : {}),
  }
}

const unescape = (text: string) =>
  text.replace(/&(?:(lt|gt|quot|apos|amp)|#(\d+)|#x([0-9a-f]+));/gi, (_, name, decimal, hex) =>
    name
      ? { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" }[name as "lt"]
      : String.fromCodePoint(decimal ? Number(decimal) : parseInt(hex, 16)),
  )

const reason = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("at "))
    .slice(0, 3)
    .join(" | ")
    .slice(0, 300)

/** Reads the JUnit file that `bun test` writes. */
export function parseReport(xml: string): Report {
  const attribute = (tag: string, name: string) =>
    unescape(tag.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`))?.[1] ?? "")
  const slashes = (file: string) => file.replaceAll("\\", "/").replace(/^\.\//, "")
  const seconds = new Map<string, number>()
  for (const [, tag = ""] of xml.matchAll(/<testsuite ([^>]*)>/g)) {
    // A suite without a line is the file itself; the others are its describe blocks.
    if (/\sline="/.test(tag)) continue
    const file = slashes(attribute(tag, "file"))
    seconds.set(file, (seconds.get(file) ?? 0) + Number(attribute(tag, "time")))
  }
  const cases = [...xml.matchAll(/<testcase ([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map(
    ([, tag = "", body = ""]) => {
      const file = slashes(attribute(tag, "file"))
      const failed = /<(failure|error)\b/.test(body)
      const text = unescape(body.replace(/<[^>]*>/g, ""))
      const at = failed ? text.replaceAll("\\", "/").split(`${file}:`)[1]?.match(/^\d+/)?.[0] : undefined
      return {
        file,
        name: [attribute(tag, "classname"), attribute(tag, "name")].filter(Boolean).join(" > "),
        line: Number(at ?? attribute(tag, "line")),
        skipped: /<skipped\b/.test(body),
        ...(failed ? { failure: reason(text) || attribute(body, "message") || "failed" } : {}),
      }
    },
  )
  return { cases, seconds }
}

const counted = (names: string[]) =>
  names.reduce((counts, name) => counts.set(name, (counts.get(name) ?? 0) + 1), new Map<string, number>())

/** Test counts and skipped names per file, in the form of test-skips.json. */
export function summarize(cases: Case[]): Skips {
  const files = Map.groupBy(cases, (item) => item.file)
  return Object.fromEntries(
    [...files].map(([file, items]) => {
      const skipped = items.filter((item) => item.skipped).map((item) => item.name)
      return [file, skipped.length ? { tests: items.length, skipped: skipped.sort() } : items.length]
    }),
  )
}

/** What the record does not cover: an unknown file, fewer tests in a file, or a skipped test it does not name. */
export function missingTests(seen: Skips, recorded: Skips) {
  const read = (value: Skips[string] = 0) => (typeof value === "number" ? { tests: value, skipped: [] } : value)
  return Object.entries(seen).flatMap(([file, value]) => {
    const now = read(value)
    const before = read(recorded[file])
    const allowed = counted(before.skipped)
    return [
      ...(file in recorded ? [] : [`${file}: ${now.tests} tests and not in the record`]),
      ...(now.tests < before.tests ? [`${file}: ${now.tests} tests, the record has ${before.tests}`] : []),
      ...[...counted(now.skipped)]
        .filter(([name, count]) => count > (allowed.get(name) ?? 0))
        .map(([name]) => `${file}: skipped and not in the record: ${name}`),
    ]
  })
}
