export * as LeanOutput from "./index.js"

import { readdirSync, rmSync, writeFileSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import type { ToolHooks } from "@vaxon/plugin/effect/tool"
import { Cause, Effect } from "effect"
import { LeanFolder } from "../folder.js"
import type { Lean, Register } from "../lean.js"
import { redact } from "../secrets.js"
import { OutputCommand } from "./command.js"
import { Rtk } from "./rtk.js"

const KEEP_MS = 7 * 24 * 60 * 60 * 1000
const TAIL_LINES = 40
const TAIL_CHARS = 4000

/** What the shell tool reports about a finished command. */
interface Ran {
  readonly exitCode?: number | null
  readonly output?: string
  readonly truncated?: boolean
  readonly fullOutputPath?: string
  readonly shellID?: string
  readonly killed?: string
  readonly signal?: string
}

const OUTPUT = "output"

export const register: Register = (lean) =>
  Effect.gen(function* () {
    const folder = yield* LeanFolder.open(lean)
    yield* Effect.sync(() => sweep(folder)).pipe(
      Effect.catchCause((cause) => Effect.logWarning("old outputs cannot be removed", { cause })),
    )
    yield* lean.ctx.tool.hook("execute.after", (event) =>
      shorten(lean, folder, event).pipe(
        // Whatever goes wrong here, the model gets the result as stock.
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.logWarning("output could not be shortened", { cause }),
        ),
      ),
    )
  })

// [SOT:seam:lean-output] replaces what the model reads; the command, its permission and its exit code stay
const shorten = Effect.fnUntraced(function* (lean: Lean, folder: LeanFolder.Folder, event: ToolHooks["execute.after"]) {
  // A Code Mode script reads the output as data, so it stays whole.
  if (event.tool !== "shell" || event.codemode || event.status !== "completed") return
  const command = (event.input as { readonly command?: unknown }).command
  if (typeof command !== "string") return
  const match = OutputCommand.match(command)
  if (!match || !lean.settings().output.kinds.includes(match.kind)) return
  const ran = event.result.output as Ran | undefined
  // Still running, stopped or timed out: there is no exit code to stand by.
  if (typeof ran?.exitCode !== "number" || ran.shellID || ran.killed || ran.signal) return
  if (event.result.metadata?.timeout) return
  // The engine puts notes of its own before and after the output; they stay.
  const parts = Array.isArray(event.result.content) ? event.result.content : []
  const shown = parts.find((part) => part.type === "text" && part.text === ran.output)
  if (shown?.type !== "text") return
  const program = yield* Rtk.find
  if (!program) return
  const file = ran.truncated ? ran.fullOutputPath : undefined
  if (ran.truncated && !file) return
  const full = file ? yield* Effect.promise(() => read(file)) : ran.output
  if (!full) return
  const env = yield* lean.environment("check", { ...process.env })
  const filtered = yield* Rtk.pipe(program, match.filter, full, env)
  if (!filtered) return

  const name = `${event.sessionID}-${event.messageID}-${event.id}.log`.replace(/[^\w.-]/gu, "_")
  const saved = file ?? path.join(lean.folders.lean, OUTPUT, name)
  // A filter can miss the failure or even report success, so a failed command keeps its last lines.
  const text = [
    filtered,
    ...(ran.exitCode === 0 ? [] : [`Last lines:\n${tail(full)}`]),
    `[Shortened by RTK, exit code ${ran.exitCode}. Full output: ${saved}]`,
  ].join("\n\n")
  if (text.length >= shown.text.length) return
  if (!file) yield* Effect.sync(() => save(folder, name, redact(full)))
  event.result = { ...event.result, content: parts.map((part) => (part === shown ? { type: "text", text } : part)) }
  yield* lean.services.log.write({
    kind: "feature",
    session: event.sessionID,
    agent: event.agent,
    name: "short output",
    status: "ok",
    feature: "output",
    before: tokens(shown.text),
    after: tokens(text),
    basis: "estimated",
  })
})

const tokens = (text: string) => Math.ceil(text.length / 4)

const tail = (text: string) => text.trimEnd().split("\n").slice(-TAIL_LINES).join("\n").slice(-TAIL_CHARS)

async function read(file: string) {
  if ((await stat(file)).size > Rtk.MAX_BYTES) return
  return readFile(file, "utf8")
}

function save(folder: LeanFolder.Folder, name: string, text: string) {
  folder.prepare(OUTPUT)
  writeFileSync(folder.file(`${OUTPUT}/.gitignore`), "*\n", { mode: 0o600 })
  writeFileSync(folder.file(`${OUTPUT}/${name}`), text, { mode: 0o600 })
}

/** Removes saved outputs after the time the engine keeps its own. */
function sweep(folder: LeanFolder.Folder) {
  if (!folder.has(OUTPUT)) return
  const directory = folder.file(OUTPUT)
  for (const name of readdirSync(directory).filter((name) => name.endsWith(".log"))) {
    const file = path.join(directory, name)
    const info = LeanFolder.look(file)
    if (!info?.isFile() || Date.now() - info.mtimeMs <= KEEP_MS) continue
    try {
      rmSync(file, { force: true })
    } catch {}
  }
}
