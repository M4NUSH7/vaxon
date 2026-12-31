import { copyFile, mkdtemp } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const exe = process.platform === "win32" ? ".exe" : ""

/** Builds the stand-in once and puts it into a new folder under each of the given names. */
export async function standins(names: ReadonlyArray<string>) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "vaxon-output-bin-"))
  const built = path.join(folder, `standin${exe}`)
  const child = Bun.spawn(
    [process.execPath, "build", "--compile", path.join(import.meta.dir, "standin.ts"), "--outfile", built],
    { cwd: folder, stdout: "pipe", stderr: "pipe" },
  )
  const errors = await new Response(child.stderr).text()
  if ((await child.exited) !== 0) throw new Error(`the stand-in could not be built: ${errors}`)
  for (const name of names) await copyFile(built, path.join(folder, `${name}${exe}`))
  return folder
}
