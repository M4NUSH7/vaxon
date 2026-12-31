import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"

export const item = (id: string) => join(import.meta.dirname, "items", id)

/** Every file below a folder, by its path with forward slashes. */
export function read(folder: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((path) => [relative(folder, path).replaceAll("\\", "/"), readFileSync(path, "utf8")]),
  )
}
