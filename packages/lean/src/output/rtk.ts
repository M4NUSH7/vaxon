export * as Rtk from "./rtk.js"

import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { access } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"

const LIMIT_MS = 10_000
export const MAX_BYTES = 8 * 1024 * 1024

/** The RTK program on PATH. Only absolute folders count, so a project cannot put its own program in its place. */
export const find = Effect.promise(async () => {
  const name = process.platform === "win32" ? "rtk.exe" : "rtk"
  for (const folder of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(folder)) continue
    const file = path.join(folder, name)
    const found = await access(file, constants.X_OK).then(
      () => true,
      () => false,
    )
    if (found) return file
  }
})

/** Sends `text` through one RTK filter; nothing when RTK fails or answers with nothing. */
export const pipe = (program: string, filter: string, text: string, env: Record<string, string | undefined>) =>
  Effect.promise(
    (signal) =>
      new Promise<string | undefined>((resolve) => {
        const child = execFile(
          program,
          ["pipe", "-f", filter],
          {
            // Outside the project, so that RTK reads no settings or filters from it.
            cwd: os.tmpdir(),
            env: { ...env, RTK_TELEMETRY_DISABLED: "1", RTK_TEE: "0" },
            maxBuffer: MAX_BYTES,
            timeout: LIMIT_MS,
            windowsHide: true,
            signal,
          },
          (error, stdout) => resolve(error ? undefined : stdout.trim() || undefined),
        )
        // RTK may end before it has read everything; its exit then says what happened.
        child.stdin?.on("error", () => {})
        child.stdin?.end(text)
      }),
  )
