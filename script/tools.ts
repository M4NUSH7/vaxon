// The one pinned ripgrep that tests use: `bun script/tools.ts --check` finds it, `--install` downloads and verifies it.
import { existsSync } from "node:fs"
import { join } from "node:path"
import { PLATFORM, VERSION } from "../packages/core/src/ripgrep/release"
import { resolveRipgrep } from "../packages/cli/script/ripgrep"

const root = join(import.meta.dir, "..")
const executable = process.platform === "win32" ? "rg.exe" : "rg"

/** Where the build of the tool keeps its copy, and where --install puts it; undefined when no copy exists for this system. */
export function cachedRipgrep() {
  const config = PLATFORM[`${process.arch}-${process.platform}` as keyof typeof PLATFORM]
  const release = config && `${VERSION}-${config.platform}`
  return release && join(root, "packages/cli/.cache/ripgrep", release, `ripgrep-${release}`, executable)
}

function candidates() {
  return [cachedRipgrep(), join(root, ".scratch/rg", executable), Bun.which("rg")].filter(
    (file): file is string => !!file && existsSync(file),
  )
}

/** The path of a ripgrep that reports the pinned version, or an error that names what was found instead. */
export function findRipgrep(files = candidates()) {
  const wrong: string[] = []
  for (const file of files) {
    const run = Bun.spawnSync([file, "--version"], { stdout: "pipe", stderr: "ignore" })
    const [found = ""] = run.stdout.toString().split(/\r?\n/)
    if (run.exitCode === 0 && found.split(" ")[1] === VERSION) return file
    wrong.push(`${file} is "${found}"`)
  }
  throw new Error(
    `ripgrep ${VERSION} is needed and was not found${wrong.length ? ` (${wrong.join("; ")})` : ""}. ` +
      `Put it on PATH or run: bun script/tools.ts --install`,
  )
}

if (import.meta.main) {
  const mode = process.argv[2]
  if (process.argv.length !== 3 || (mode !== "--check" && mode !== "--install")) {
    console.error("usage: bun script/tools.ts --check | --install")
    process.exit(2)
  }
  try {
    if (mode === "--install" && !(await resolveRipgrep({ os: process.platform, arch: process.arch })))
      throw new Error(`no pinned ripgrep for ${process.platform} ${process.arch}`)
    console.log(`ripgrep ${VERSION}: ${findRipgrep()}`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
