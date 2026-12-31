import path from "node:path"
import { realpath, stat } from "node:fs/promises"

export function configDirectories(config: string, cwd: string) {
  return [...new Set([config, ...ancestors(cwd).map((directory) => path.join(directory, ".vaxon"))])]
}

export function projectConfigDirectories(project: string, cwd: string) {
  const directories = ancestors(cwd)
  return directories
    .slice(directories.indexOf(path.resolve(project)))
    .map((directory) => path.join(directory, ".vaxon"))
}

/**
 * The folders that wait for a yes. By the rule of the engine the user's own never do: the settings folder, and what lies
 * directly in the home folder.
 */
// [lean] stock loads them all
export async function foreignDirectories(directories: readonly string[], config: string, home: string) {
  const real = (item: string) => realpath(item).catch(() => path.resolve(item))
  const [settings, own] = await Promise.all([real(config), real(home)])
  const foreign = await Promise.all(
    directories.map(async (item) => {
      const parent = await real(path.dirname(item))
      return (
        parent !== own && !contains(settings, path.join(parent, path.basename(item))) && (await real(item)) !== settings
      )
    }),
  )
  return directories.filter((_, index) => foreign[index])
}

/** Whether `item` is `folder` or lies below it. */
export function contains(folder: string, item: string) {
  const relative = path.relative(folder, item)
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

export async function localProjectDirectory(cwd: string) {
  const directories = ancestors(cwd)
  const repositories = await Promise.all(
    directories.map((directory) =>
      Promise.all(
        [".git", ".hg"].map((name) =>
          stat(path.join(directory, name)).then(
            () => true,
            (error) => (isMissingPath(error) ? false : Promise.reject(error)),
          ),
        ),
      ).then((matches) => matches.some(Boolean)),
    ),
  )
  return directories.findLast((_, index) => repositories[index]) ?? path.resolve(cwd)
}

export function isMissingPath(error: unknown) {
  if (!error || typeof error !== "object") return false
  const code = "code" in error ? error.code : undefined
  return code === "ENOENT" || code === "ENOTDIR"
}

function ancestors(cwd: string) {
  const directories: string[] = []
  for (let current = path.resolve(cwd); ; current = path.dirname(current)) {
    directories.push(current)
    if (path.dirname(current) === current) break
  }
  return directories.reverse()
}
