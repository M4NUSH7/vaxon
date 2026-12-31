export * as LeanMemoryMark from "./mark.js"

import { createHash } from "node:crypto"
import { lstat, readFile } from "node:fs/promises"
import path from "node:path"
import { Effect, Option, Stream } from "effect"
import { ChildProcess } from "effect/process"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import type { Lean } from "../../lean.js"
import type { Fact, MarkedFact, Trust } from "../../services.js"
import type { Found } from "./weigh.js"

/** How long git and the reading of the files may take for one commit. */
export const LIMIT_MS = 2_000
/** A larger file is not read, so nobody knows whether it changed. */
const MAX_BYTES = 20_000_000
const AT_ONCE = 16
/** A name such as `HEAD` or a branch moves on, so only a hash names what the files were. */
const COMMIT = /^[0-9a-f]{7,64}$/i
const TRUSTED: readonly Trust[] = ["user", "check", "script"]

const UNREADABLE = "its commit cannot be read here"

// [SOT:policy:fact-mark] which facts are used as they are; whatever is not certain is checked again
export const make =
  (lean: Pick<Lean, "folders" | "environment">, spawner: ChildProcessSpawner["Service"]) =>
  /** `judged`: somebody was asked which of the facts contradict each other. */
  (found: Found, judged: boolean): Effect.Effect<readonly MarkedFact[]> =>
    Effect.gen(function* () {
      const against = new Set(found.conflicting.flat())
      const alone = judged || found.facts.length < 2
      const doubts = new Map(found.facts.map((fact) => [fact, doubt(fact, against, alone)] as const))
      const open = found.facts.filter((fact) => fact.files.length && !doubts.get(fact))
      yield* Effect.forEach(
        Map.groupBy(open, (fact) => fact.commit!.toLowerCase()),
        ([commit, facts]) =>
          compare(lean, spawner, commit, facts).pipe(
            Effect.map((reasons) => facts.forEach((fact, index) => doubts.set(fact, reasons[index]))),
          ),
        { concurrency: "unbounded", discard: true },
      )
      return found.facts.map((fact): MarkedFact => {
        const reason = doubts.get(fact)
        return reason ? { ...fact, mark: "check again", reason } : { ...fact, mark: "use" }
      })
    })

/** What speaks against a fact before any file is looked at. */
function doubt(fact: Fact, against: ReadonlySet<string>, compared: boolean): string | undefined {
  if (!TRUSTED.includes(fact.trust)) return "written by a model"
  if (against.has(fact.id)) return "contradicts another fact"
  if (!compared) return "nobody could tell whether it contradicts another fact"
  if (fact.files.length && !COMMIT.test(fact.commit ?? "")) return "names files but no commit"
  return undefined
}

/** For each fact why its files are not known to be as in the commit; nothing when they are. */
export const compare = (
  lean: Pick<Lean, "folders" | "environment">,
  spawner: ChildProcessSpawner["Service"],
  commit: string,
  facts: readonly Pick<Fact, "files">[],
): Effect.Effect<readonly (string | undefined)[]> =>
  Effect.gen(function* () {
    const root = lean.folders.project
    const names = new Map(facts.flatMap((fact) => fact.files).map((file) => [file, inside(root, file)] as const))
    const asked = [...new Set([...names.values()].filter((name) => name !== undefined))]
    const tree = asked.length ? yield* list(lean, spawner, commit, asked) : new Map<string, Entry>()
    if (!tree) return facts.map(() => UNREADABLE)
    const states = new Map(
      yield* Effect.forEach(
        asked,
        (name) =>
          Effect.promise(() => state(path.join(root, name), tree.get(name))).pipe(
            Effect.map((why) => [name, why] as const),
          ),
        { concurrency: AT_ONCE },
      ),
    )
    return facts.map((fact) =>
      fact.files
        .map((file) => {
          const name = names.get(file)
          return name === undefined ? "names a file outside this project" : states.get(name)
        })
        .find((why) => why !== undefined),
    )
  }).pipe(
    Effect.timeoutOption(LIMIT_MS),
    Effect.map(Option.getOrElse(() => facts.map(() => "git did not answer in time"))),
  )

/** The path below the project as git writes it; nothing for the project itself and for everything outside. */
function inside(root: string, file: string) {
  const name = path.relative(root, path.resolve(root, file))
  if (!name || name === ".." || name.startsWith(`..${path.sep}`) || path.isAbsolute(name)) return undefined
  return name.split(path.sep).join("/")
}

interface Entry {
  readonly mode: string
  readonly hash: string
}

/**
 * What a commit holds under these names. The files are compared here and not by `git diff`, which says nothing about a
 * file it does not track, trusts marks in its index and starts the filters that the project names.
 */
const list = (
  lean: Pick<Lean, "folders" | "environment">,
  spawner: ChildProcessSpawner["Service"],
  commit: string,
  names: readonly string[],
): Effect.Effect<ReadonlyMap<string, Entry> | undefined> =>
  git(lean, spawner, ["--literal-pathspecs", "ls-tree", "-z", commit, "--", ...names]).pipe(
    Effect.map((output) =>
      output === undefined
        ? undefined
        : new Map(
            output.split("\0").flatMap((row) => {
              const [, mode, hash, name] = row.match(/^(\d+) \w+ ([0-9a-f]+)\t(.+)$/s) ?? []
              return mode && hash && name ? [[name, { mode, hash }] as const] : []
            }),
          ),
    ),
  )

/** What git prints in the project's folder; nothing when it fails. The caller limits the time. */
export const git = (
  lean: Pick<Lean, "folders" | "environment">,
  spawner: ChildProcessSpawner["Service"],
  args: readonly string[],
): Effect.Effect<string | undefined> =>
  Effect.scoped(
    Effect.gen(function* () {
      // Without the variable a partial clone would ask its server about an unknown commit.
      const env = yield* lean.environment("check", { ...process.env, GIT_NO_LAZY_FETCH: "1" })
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", args, {
          cwd: lean.folders.project,
          env,
          extendEnv: false,
          stdin: "ignore",
          stderr: "ignore",
          killSignal: "SIGKILL",
        }),
      )
      const [output, exit] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode], {
        concurrency: 2,
      })
      return Number(exit) === 0 ? output : undefined
    }),
  ).pipe(Effect.orElseSucceed(() => undefined))

/** Why a file is not known to be as in the commit; nothing when it is. */
async function state(file: string, entry: Entry | undefined) {
  if (!entry) return "a file is not in its commit"
  const cannot = "a file cannot be compared"
  // Folders, links and other repositories have modes of their own.
  if (!entry.mode.startsWith("100")) return cannot
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.size > MAX_BYTES) return cannot
    return same(await readFile(file), entry.hash, process.platform === "win32") ? undefined : "a file changed since"
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined
    return code === "ENOENT" || code === "ENOTDIR" ? "a file is gone" : cannot
  }
}

/** Whether git would store this content under this hash. On Windows it may have written the line ends in another way. */
export function same(content: Buffer, hash: string, windows: boolean) {
  const kind = hash.length === 64 ? "sha256" : "sha1"
  const of = (bytes: Buffer) => createHash(kind).update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
  if (of(content) === hash) return true
  if (!windows || content.includes(0) || !content.includes("\r\n")) return false
  return of(Buffer.from(content.toString("latin1").replaceAll("\r\n", "\n"), "latin1")) === hash
}
