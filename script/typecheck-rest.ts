#!/usr/bin/env bun
// Type-checks every tracked TypeScript file under packages/ and script/ that no package's own type check reads.
// Errors that already exist are counted per file in script/type-errors.json; a count may only go down.
// Usage: bun script/typecheck-rest.ts [--record]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"

/** Per file: the number of errors for each error code. */
type Errors = Record<string, Record<string, number>>

const record = "script/type-errors.json"
const slashes = (file: string) => file.replaceAll("\\", "/")

/** The project files that the `typecheck` script of a package reads. */
function projects(folder: string) {
  const manifest = path.join(folder, "package.json")
  const script: string = existsSync(manifest)
    ? (JSON.parse(readFileSync(manifest, "utf8")).scripts?.typecheck ?? "")
    : ""
  return script
    .split("&&")
    .map((part) => part.trim())
    .filter((part) => part.startsWith("bun check"))
    .map((part) => ({
      file: path.join(folder, part.match(/(?:-p|--project)[ =](\S+)/)?.[1] ?? "tsconfig.json"),
      build: /\s-b\b/.test(part),
    }))
}

/** Tracked and new TypeScript files that no type check of a package reads, relative to the root. */
export function uncovered(root: string) {
  const covered = new Set<string>()
  const read = new Set<string>()
  const add = (file: string, build: boolean) => {
    if (read.has(file)) return
    read.add(file)
    const host = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} }
    const parsed = ts.getParsedCommandLineOfConfigFile(file, {}, host)
    if (!parsed) throw new Error(`cannot read ${slashes(path.relative(root, file))}`)
    for (const name of parsed.fileNames) covered.add(slashes(path.relative(root, name)))
    if (build) for (const next of parsed.projectReferences ?? []) add(ts.resolveProjectReferencePath(next), true)
  }
  for (const name of readdirSync(path.join(root, "packages")))
    for (const project of projects(path.join(root, "packages", name))) add(project.file, project.build)
  const listed = Bun.spawnSync(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "packages", "script"],
    { cwd: root },
  )
  if (!listed.success) throw new Error(`git ls-files failed: ${listed.stderr.toString().trim()}`)
  return listed.stdout
    .toString()
    .split("\0")
    .filter((file) => /\.[cm]?tsx?$/.test(file) && !/\.d\.[cm]?ts$/.test(file))
    .filter((file) => !covered.has(file) && existsSync(path.join(root, file)))
    .sort()
}

/** One compiler run per package, with the package's own settings and only the files that were left out. */
async function compile(root: string, files: string[], env: Record<string, string>) {
  const lines: { file: string; code: string; text: string }[] = []
  const faults: string[] = []
  const groups = Map.groupBy(files, (file) => (file.startsWith("packages/") ? file.split("/")[1]! : ""))
  for (const [name, group] of groups) {
    const config = path.join(root, "node_modules/.cache/checks", `tsconfig.rest-${name || "script"}.json`)
    const own = path.join(root, "packages", name, "tsconfig.json")
    const relative = (file: string) => slashes(path.relative(path.dirname(config), file))
    await Bun.write(
      config,
      JSON.stringify({
        extends: name && existsSync(own) ? relative(own) : "@tsconfig/bun/tsconfig.json",
        compilerOptions: {
          types: ["bun"],
          module: "Preserve",
          moduleResolution: "bundler",
          noEmit: true,
          composite: false,
          incremental: false,
          declaration: false,
          emitDeclarationOnly: false,
          tsBuildInfoFile: null,
          noUncheckedIndexedAccess: false,
          rootDir: relative(root) || ".",
        },
        files: group.map((file) => relative(path.join(root, file))),
        include: [],
        references: [],
      }),
    )
    const child = Bun.spawn([process.execPath, "x", "--no-install", "tsc", "--pretty", "false", "-p", config], {
      cwd: root,
      env,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const errors = out.split(/\r?\n/).filter((line) => /\berror TS\d+:/.test(line))
    const listed = new Set(group)
    for (const text of errors) {
      const [, file = "", number = ""] = text.match(/^(.+?)\(\d+,\d+\): error (TS\d+):/) ?? []
      if (!file) faults.push(`${name || "script"}: ${text}`)
      // Files read by another project were checked there, with the settings meant for them.
      else if (listed.has(slashes(file))) lines.push({ file: slashes(file), code: number, text })
    }
    if (code && !errors.length) faults.push(`${name || "script"}: the compiler ended with ${code}\n${out}${err}`)
  }
  return { lines, faults }
}

const count = (lines: { file: string; code: string }[]) => {
  const errors: Errors = {}
  for (const { file, code } of lines) (errors[file] ??= {})[code] = (errors[file]?.[code] ?? 0) + 1
  return errors
}

export function compareErrors(seen: Errors, recorded: Errors) {
  return [...new Set([...Object.keys(seen), ...Object.keys(recorded)])].sort().flatMap((file) =>
    [...new Set([...Object.keys(seen[file] ?? {}), ...Object.keys(recorded[file] ?? {})])].flatMap((code) => {
      const now = seen[file]?.[code] ?? 0
      const before = recorded[file]?.[code] ?? 0
      if (now === before) return []
      return [{ file, code, now, before }]
    }),
  )
}

export async function checkRest(root: string, env: Record<string, string>) {
  const files = uncovered(root)
  const { lines, faults } = await compile(root, files, env)
  const recorded: Errors = existsSync(path.join(root, record))
    ? JSON.parse(readFileSync(path.join(root, record), "utf8"))
    : {}
  const problems = compareErrors(count(lines), recorded).flatMap(({ file, code, now, before }) =>
    now > before
      ? [
          `${file}: ${now} errors ${code}, ${before} are recorded. Fix the new one:`,
          ...lines.filter((line) => line.file === file && line.code === code).map((line) => `  ${line.text}`),
        ]
      : [`${file}: ${now} errors ${code}, ${before} are recorded. Lower the number in ${record}.`],
  )
  const output = [...faults, ...problems, `typecheck:rest: ${files.length} files, ${lines.length} errors`]
  return { ok: !faults.length && !problems.length && files.length > 0, output: `${output.join("\n")}\n` }
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, "..")
  if (process.argv.includes("--record")) {
    const { lines, faults } = await compile(root, uncovered(root), process.env as Record<string, string>)
    if (faults.length) throw new Error(faults.join("\n"))
    const sorted = Object.entries(count(lines))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([file, codes]) => [file, Object.fromEntries(Object.entries(codes).sort())])
    writeFileSync(path.join(root, record), `${JSON.stringify(Object.fromEntries(sorted), null, 2)}\n`)
    console.log(`${lines.length} errors in ${sorted.length} files recorded`)
  } else {
    const { ok, output } = await checkRest(root, process.env as Record<string, string>)
    console.log(output)
    process.exit(ok ? 0 : 1)
  }
}
