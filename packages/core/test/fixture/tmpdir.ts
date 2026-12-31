import fs from "fs/promises"
import os from "os"
import path from "path"
import { Effect } from "effect"

type TempDir = { readonly path: string }

export const tmpdir = async (prefix = "vaxon-core-test-") => {
  const dir = await make(prefix)
  return {
    path: dir,
    [Symbol.asyncDispose]() {
      return remove(dir)
    },
  }
}

export const tmpdirScoped = (prefix = "vaxon-core-test-") =>
  Effect.acquireRelease(
    Effect.tryPromise(() => make(prefix)),
    (dir) => Effect.tryPromise(() => remove(dir)).pipe(Effect.orDie),
  ).pipe(Effect.map((path) => ({ path })))

export const withTempDir = <A, E, R>(body: (tmp: TempDir) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.tryPromise(() => make("vaxon-core-test-")),
    (path) => body({ path }),
    (dir) => Effect.tryPromise(() => remove(dir)).pipe(Effect.orDie),
  )

const make = async (prefix: string) => fs.realpath(await fs.mkdtemp(path.join(await root(), prefix)))

const checked = new Map<string, Promise<string>>()

// Config discovery climbs through every parent, so a folder inside a real home would load the owner's own files.
// Checked once per temp folder, before any test can put such a folder into its own home.
function root() {
  const temporary = os.tmpdir()
  const known = checked.get(temporary) ?? choose(temporary)
  checked.set(temporary, known)
  return known
}

async function choose(temporary: string) {
  if (!(await configAbove(temporary))) return temporary
  const outside =
    process.env.VAXON_TEST_ROOT ??
    (process.platform === "win32" ? path.join(process.env.SystemDrive ?? "C:", "/vaxon-test") : "/tmp")
  await fs.mkdir(outside, { recursive: true })
  const found = await configAbove(outside)
  if (found)
    throw new Error(
      `Tests would read ${found}, which lies above the test folder ${outside}. ` +
        "Set VAXON_TEST_ROOT to a folder with no .agents, .claude or .vaxon above it and run the test again.",
    )
  return outside
}

async function configAbove(directory: string): Promise<string | undefined> {
  const real = await fs.realpath(directory)
  for (const name of [".agents", ".claude", ".vaxon"]) {
    const candidate = path.join(real, name)
    if (await fs.stat(candidate).catch(() => undefined)) return candidate
  }
  const parent = path.dirname(real)
  return parent === real ? undefined : configAbove(parent)
}

// Bun's callback APIs expose short paths and can hang during recursive removal on Windows.
async function remove(dir: string, retries = 30): Promise<void> {
  try {
    await fs.rm(dir, { recursive: true, force: true })
  } catch (error) {
    if (retries === 0 || !error || typeof error !== "object" || !("code" in error) || error.code !== "EBUSY")
      throw error
    Bun.gc(true)
    await Bun.sleep(100)
    return remove(dir, retries - 1)
  }
}
