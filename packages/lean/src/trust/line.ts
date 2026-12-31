export * as LeanTrustLine from "./line.js"

import path from "node:path"
import { LeanTrust } from "./index.js"

export interface Server {
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
}

const known: { directory?: string; loads?: "stock" | "yes"; checks?: boolean } = {}

// [SOT:seam:trust-mini] for the small interface, whose themes load in the process that asked for the line
export const loads = (directory: string) => (known.directory === directory ? known.loads : undefined)

/** Whether the checks are on there, by the last answer; not known counts as off. */
export const checks = (directory: string) =>
  known.directory !== undefined && path.resolve(known.directory) === path.resolve(directory) && known.checks === true

/** The folder of the last answer about its settings. */
export const asked = () => known.directory

/** Calls one method of the engine and waits until it has loaded the folder, or the signal ends it. */
async function call(server: Server, directory: string, method: string, input: unknown, signal: AbortSignal) {
  const url = new URL(`/api/rpc/vaxon.lean/${method}`, server.url)
  url.searchParams.set("location[directory]", directory)
  while (!signal.aborted) {
    const answer = await fetch(url, {
      method: "POST",
      headers: { ...server.headers, "content-type": "application/json" },
      body: JSON.stringify({ input }),
      signal,
    })
      .then(async (response) => ({ ok: response.ok, body: await response.json() }))
      .catch(() => undefined)
    if (answer?.ok) return { output: answer.body?.output }
    if (answer?.body?.type !== "rpc.unavailable") return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/**
 * The line for a command without a dialog, when the settings of this folder were not loaded. A server that cannot say
 * has nothing to tell.
 */
export async function read(server: Server, directory: string, signal: AbortSignal): Promise<string | undefined> {
  const answer = await call(server, directory, "settings", {}, signal)
  if (!answer) return
  const output = answer.output
  known.directory = directory
  known.loads = undefined
  const mode = output?.settings?.checks?.mode
  known.checks = mode !== undefined && mode !== "off"
  if (output?.question) return LeanTrust.notice(output.question)
  if (output?.settings?.trust && LeanTrust.opens(output, LeanTrust.sameMachine(server.url)))
    known.loads = output.settings.trust.enabled ? "yes" : "stock"
}

export interface State {
  readonly enabled: boolean
  readonly question?: LeanTrust.Question
}

/** What waits for a yes in the files as they are now; nothing when the server cannot say. */
export async function state(server: Server, directory: string, signal: AbortSignal): Promise<State | undefined> {
  // An empty hash allows nothing and makes the engine read the files again.
  await allow(server, directory, "", signal)
  const output = (await call(server, directory, "settings", {}, signal))?.output
  if (typeof output?.settings?.trust?.enabled !== "boolean") return
  return { enabled: output.settings.trust.enabled, question: output.question }
}

/** The yes to exactly the files of this hash. False when they are others by now, nothing when the server cannot say. */
export async function allow(
  server: Server,
  directory: string,
  hash: string,
  signal: AbortSignal,
): Promise<boolean | undefined> {
  return (await call(server, directory, "allow", { hash }, signal))?.output?.allowed
}

/** What the dialog shows, for a terminal or a file. */
export function list(question: LeanTrust.Question): string {
  const part = (title: string, lines: readonly string[]) =>
    lines.length ? [title, ...lines.map((line) => `  ${line}`), ""] : []
  const unchecked = question.hash === LeanTrust.UNCHECKED
  return [
    question.programs
      ? unchecked
        ? "The programs of this repository cannot be allowed"
        : "Trust the programs of this repository?"
      : question.changed
        ? "This project's settings changed"
        : "Trust this project's settings?",
    LeanTrust.clean(question.project),
    "",
    ...part("What they start or change", question.starts),
    ...part("Files", question.files),
    ...(question.programs
      ? unchecked
        ? []
        : [
            "Until you say yes, these programs are not started, and what needs them, such as the status, stays empty.",
            "Not checked: what these programs themselves read and start.",
          ]
      : [
          question.changed
            ? "Until you say yes, the settings you allowed before stay in force and new ones do not load."
            : "Until you say yes, none of this loads, plugins and themes for the interface included.",
          `Not checked: packages that the tool downloads or that lie next to a plugin outside .vaxon, code that these files import from elsewhere, and files outside the project that a pattern in the settings covers. ${LeanTrust.NETWORK}`,
        ]),
    ...(unchecked ? [] : [question.programs ? LeanTrust.AFTER_PROGRAMS : LeanTrust.AFTER_YES]),
    "",
    `Hash: ${question.hash}`,
  ].join("\n")
}

/** The folder a session works in, which can be another one than that of the command. */
export async function folder(server: Server, sessionID: string, signal: AbortSignal): Promise<string | undefined> {
  const url = new URL(`/api/session/${encodeURIComponent(sessionID)}`, server.url)
  const body = await fetch(url, { headers: { ...server.headers }, signal })
    .then((response) => (response.ok ? response.json() : undefined))
    .catch(() => undefined)
  const directory = body?.data?.location?.directory
  return typeof directory === "string" ? directory : undefined
}

/** Writes that line where it does not mix with an answer. */
export async function write(server: Server, directory: string, signal: AbortSignal) {
  const line = await read(server, directory, signal)
  if (line) process.stderr.write(`${line}\n`)
}

/** For a program with many sessions: the line once for each folder, without making the caller wait. */
export function once(server: Server) {
  const seen = new Set<string>()
  return (directory: string) => {
    const folder = path.resolve(directory)
    if (seen.has(folder)) return
    seen.add(folder)
    void write(server, directory, AbortSignal.timeout(30_000))
  }
}
