#!/usr/bin/env bun
// Runs every static check, prints each failure in full and exits 0 only when all of them pass.
// Usage: bun script/checks.ts [--only=<name>]   (VAXON_GATE_OUT=<file> writes the result as JSON)
import { mkdtemp, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { compare, type Allowed } from "./check-honesty"
import { checkRest } from "./typecheck-rest"

export type Check = { name: string; run: (env: Record<string, string>) => Promise<{ ok: boolean; output: string }> }
export type Result = { name: string; ok: boolean; seconds: number; output: string }

const root = path.resolve(import.meta.dir, "..")
const at = (...parts: string[]) => path.join(root, ...parts)

export async function sh(cmd: string[], env: Record<string, string>, cwd = root) {
  const child = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { ok: code === 0, output: `$ ${cmd.slice(1).join(" ")}\n${out}${err}exit ${code}\n` }
}

const bun = (name: string, args: string[], cwd = "."): Check => ({
  name,
  run: (env) => sh([process.execPath, ...args], env, at(cwd)),
})

// Both compilers build into the same folders, so each starts without the other's state.
async function forget() {
  for (const name of await readdir(at("packages")))
    await rm(at("packages", name, "node_modules/.ts-dist"), { recursive: true, force: true })
}

// --force: files under script/ are not part of turbo's hash, so a cached green can be stale.
const typecheck = (name: string): Check => ({
  name,
  run: async (env) => {
    await forget()
    return sh([process.execPath, "run", name, "--force", "--continue", "--output-logs=errors-only"], env)
  },
})

// Every file that the two checks above leave out: the root scripts, and packages or folders without a project.
const restTypes: Check = { name: "typecheck:rest", run: (env) => checkRest(root, env) }

const GENERATED = ["src/promise/generated", "src/effect/generated", "src/effect/api"]

// The client is generated into a copy, so no source file changes while tests read it.
export const generatedClient: Check = {
  name: "generated-client",
  run: async (env) => {
    const client = at("packages/client")
    const copy = path.join(client, "node_modules/.cache/check-generated")
    await rm(copy, { recursive: true, force: true })
    const listed = await sh(["git", "ls-files", "-z", "--", ...GENERATED], env, client)
    if (!listed.ok) return listed
    const committed = listed.output.slice(listed.output.indexOf("\n") + 1, listed.output.lastIndexOf("exit "))
    const files = committed.split("\0").filter(Boolean)
    for (const file of [...files, "script/generate.ts"])
      await Bun.write(path.join(copy, file), Bun.file(path.join(client, file)))
    const generated = await sh([process.execPath, "run", path.join(copy, "script/generate.ts")], env, client)
    if (!generated.ok) return generated
    const produced = (
      await Promise.all(
        GENERATED.map(async (folder) =>
          (await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: path.join(copy, folder), dot: true }))).map((file) =>
            `${folder}/${file}`.replaceAll("\\", "/"),
          ),
        ),
      )
    ).flat()
    const text = async (file: string) => (await Bun.file(file).text()).replaceAll("\r\n", "\n")
    const problems = [
      ...(files.length === 0 ? ["no committed generated file found"] : []),
      ...produced.filter((file) => !files.includes(file)).map((file) => `not committed: packages/client/${file}`),
      ...(await Promise.all(
        files.map(async (file) => {
          if (!produced.includes(file)) return `no longer generated: packages/client/${file}`
          if ((await text(path.join(copy, file))) !== (await text(path.join(client, file))))
            return `stale: packages/client/${file}`
        }),
      )),
    ].filter(Boolean)
    await rm(copy, { recursive: true, force: true })
    return {
      ok: problems.length === 0,
      output: problems.length
        ? `${problems.join("\n")}\nRun \`bun run script/generate.ts\` in packages/client.\n`
        : generated.output,
    }
  },
}

// Upstream never ran this lint, so its old hits are recorded with the other exceptions and may only shrink.
const effectPatterns: Check = {
  name: "lint:effect-patterns",
  run: async (env) => {
    const manifest = await Bun.file(at("package.json")).json()
    const [tool, ...args] = (manifest.scripts["lint:effect-patterns"] as string).split(" ")
    const child = Bun.spawn([process.execPath, "x", "--no-install", tool!, ...args, "--json=compact"], {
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
    if (!out.startsWith("[")) return { ok: false, output: `${out}${err}exit ${code}\n` }
    const hits = (
      JSON.parse(out) as { ruleId: string; file: string; lines: string; range: { start: { line: number } } }[]
    ).map((match) => ({
      rule: `lint:${match.ruleId}`,
      file: match.file.replaceAll("\\", "/"),
      at: match.lines.split("\n")[0]!.trim(),
      line: match.range.start.line + 1,
    }))
    const allowed = (await Bun.file(at("script/honesty-allowed.json")).json()) as Allowed[]
    const { added, stale } = compare(
      hits,
      allowed.filter((entry) => entry.rule.startsWith("lint:")),
    )
    const problems = [
      ...added.map((hit) => `${hit.file}:${hit.line} ${hit.rule}: "${hit.at}". Fix: change the code.`),
      ...stale.map(
        (entry) =>
          `script/honesty-allowed.json ${entry.rule}: "${entry.at}" is no longer in ${entry.file}. Fix: delete this entry.`,
      ),
    ]
    return { ok: problems.length === 0, output: problems.map((line) => `${line}\n`).join("") }
  },
}

const lintChanged: Check = {
  name: "lint:changed",
  run: async (env) => {
    for (const base of ["main", "origin/main"])
      if ((await sh(["git", "rev-parse", "--verify", "--quiet", base], env)).ok)
        return sh([process.execPath, "run", "lint:changed", base], env)
    return { ok: false, output: "lint:changed needs a main branch to compare with: fetch main.\n" }
  },
}

// Each lane runs one check at a time; the lanes run side by side, so at most three checks run at once.
export const LANES: Check[][] = [
  [
    typecheck("typecheck"),
    typecheck("typecheck:tsc"),
    restTypes,
    // The plugin package is left out: its build copies files from a desktop package this tree does not have.
    bun("build:libraries", [
      "x",
      "--no-install",
      "turbo",
      "build",
      "--force",
      "--continue",
      "--concurrency=3",
      "--output-logs=errors-only",
      "--filter={./packages/cli}^...",
      "--filter=!{./packages/plugin}",
    ]),
  ],
  [
    bun("oxlint", ["x", "--no-install", "oxlint"]),
    lintChanged,
    bun("greys", ["script/check-greys.ts"]),
    bun("providers", ["script/providers.ts", "--check"], "packages/ai"),
    bun("provider-packages", ["script/provider-packages.ts", "--check"], "packages/core"),
    effectPatterns,
    bun("lint:effect-simplifications", ["run", "lint:effect-simplifications"]),
    bun("test:lint-rules", ["run", "test:lint-rules"]),
    bun("test:effect-simplification-rules", ["run", "test:effect-simplification-rules"]),
    bun("honesty", ["script/check-honesty.ts"]),
  ],
  [
    bun("generated-openapi", ["run", "check:generated"], "packages/protocol"),
    generatedClient,
    bun("test:tear", ["run", "test:tear"], "packages/core"),
  ],
]

export async function runLanes(lanes: Check[][], env: Record<string, string>) {
  const results = await Promise.all(
    lanes.map(async (lane) => {
      const done: Result[] = []
      for (const check of lane) {
        const started = performance.now()
        const result = await check.run(env).catch((error) => ({ ok: false, output: `${error?.stack ?? error}\n` }))
        const seconds = Math.round((performance.now() - started) / 100) / 10
        done.push({ name: check.name, ...result, seconds })
        console.log(`${result.ok ? "pass" : "FAIL"} ${check.name} (${seconds}s)`)
      }
      return done
    }),
  )
  return results.flat()
}

if (import.meta.main) {
  const only = process.argv.find((arg) => arg.startsWith("--only="))?.slice("--only=".length)
  const unknown = process.argv.slice(2).filter((arg) => !arg.startsWith("--only="))
  const lanes = LANES.map((lane) => lane.filter((check) => only === undefined || check.name === only))
  if (unknown.length || lanes.every((lane) => lane.length === 0)) {
    console.error(
      `Usage: bun script/checks.ts [--only=<name>]\nNames: ${LANES.flat()
        .map((check) => check.name)
        .join(" ")}`,
    )
    process.exit(2)
  }
  const home = await mkdtemp(path.join(os.tmpdir(), "vaxon-checks-"))
  const { VAXON_GATE_OUT: out, BUN_OPTIONS: _bun, NODE_OPTIONS: _node, ...inherited } = process.env
  const pathKey = Object.keys(inherited).find((name) => name.toUpperCase() === "PATH") ?? "PATH"
  // The same Bun for every child, and folders of its own for anything that reads the tool's settings.
  const env = {
    ...(inherited as Record<string, string>),
    [pathKey]: `${path.dirname(process.execPath)}${path.delimiter}${inherited[pathKey] ?? ""}`,
    XDG_DATA_HOME: path.join(home, "data"),
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    XDG_STATE_HOME: path.join(home, "state"),
  }
  const results = await runLanes(lanes, env)
  const failed = results.filter((result) => !result.ok)
  for (const result of failed) console.log(`\n===== FAIL ${result.name} =====\n${result.output}`)
  console.log(
    failed.length
      ? `checks: ${failed.length} of ${results.length} failed: ${failed.map((result) => result.name).join(", ")}`
      : `checks: all ${results.length} passed`,
  )
  if (out) {
    const git = async (args: string[]) => (await Bun.$`git ${args}`.cwd(root).text()).trim()
    await Bun.write(
      out,
      JSON.stringify(
        {
          part: "checks",
          commit: await git(["rev-parse", "HEAD"]),
          clean: (await git(["status", "--porcelain"])) === "",
          os: process.platform,
          only: only ?? null,
          ok: failed.length === 0,
          checks: results.map(({ output: _, ...result }) => result),
        },
        null,
        2,
      ),
    )
  }
  await rm(home, { recursive: true, force: true }).catch(() => {})
  process.exit(failed.length === 0 ? 0 : 1)
}
