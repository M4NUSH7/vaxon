import { createHash } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const page = path.dirname(fileURLToPath(import.meta.url))

/** Names the state of the page's sources, the same on every system; `shell.json` keeps the one it was built from. */
export async function fingerprint() {
  const files = (await readdir(path.join(page, "app"), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(page, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
  const hash = createHash("sha256")
  for (const file of [...files, "index.html", "vite.config.ts"].toSorted())
    hash.update(`${file}\n${(await readFile(path.join(page, file), "utf8")).replaceAll("\r\n", "\n")}\n`)
  return hash.digest("hex")
}
