import { existsSync } from "node:fs"
import { join } from "node:path"
import { generated } from "./generated.js"
import { item, read } from "./load.js"

/** The known way to solve a task: the files that change, kept apart from what the model is given. */
export function solution(id: string): Record<string, string> {
  const folder = join(item(id), "solution")
  return { ...generated[id]?.solution, ...(existsSync(folder) ? read(folder) : {}) }
}
