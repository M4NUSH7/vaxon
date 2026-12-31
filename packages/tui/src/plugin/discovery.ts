import { readdir, readFile, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { localSource } from "@vaxon/plugin/source"
import type { VaxonClient } from "@vaxon/client"
import { Hash } from "@vaxon/util/hash"
import { LeanRpc } from "@vaxon/lean/rpc"
import { LeanTrust } from "@vaxon/lean/trust/index"
import {
  contains,
  foreignDirectories,
  isMissingPath,
  localProjectDirectory,
  projectConfigDirectories,
} from "../util/config-directories"

export { localSource }

// [lean] what the engine says about the settings of the open project
export interface ProjectAnswer {
  /** Its plugins and themes for the interface may load. */
  readonly open: boolean
  readonly question?: LeanTrust.Question
  /** [lean] what `take` gave before the engine read the files that this answer is for */
  readonly content?: string
}

export interface ProjectTrust {
  /** Closed when no answer comes soon. `fresh` reads the files again; `take` runs first if a yes is needed. */
  readonly ask: (fresh?: boolean, take?: () => Promise<string>) => Promise<ProjectAnswer>
  /** Calls back when the answer is no longer the one that `ask` gave. */
  readonly subscribe: (listener: () => void) => () => void
}

/** How long a start waits for the engine, which may still be loading the project. */
const PATIENCE = 2_000
const CLOSED: ProjectAnswer = { open: false }

type Client = {
  readonly api: Pick<VaxonClient, "rpc">
  readonly url: string | undefined
  readonly event: {
    readonly on: (type: "config.updated" | "plugin.updated" | "server.connected", handler: () => void) => () => void
  }
}

// [lean] one for each part that loads something: it remembers the answer that this part went by
export function createProjectTrust(client: Client, cwd: string, local?: boolean): ProjectTrust {
  const listeners = new Set<() => void>()
  let used: string | undefined
  let late: ProjectAnswer | undefined
  const key = (answer: ProjectAnswer) => JSON.stringify([answer.open, answer.question?.hash])
  const read = async (
    fresh: boolean,
    end: number,
    take?: () => Promise<string>,
    content?: string,
  ): Promise<ProjectAnswer> => {
    const rpc = client.api.rpc(LeanRpc.Definition)
    const at = { location: { directory: cwd } }
    while (true) {
      const answer = await (fresh ? rpc.allow({ hash: "" }, at) : Promise.resolve()) // allows nothing, reads everything
        .then(() => rpc.settings({}, at))
        .catch((error: unknown) => (unavailable(error) && Date.now() < end ? ("later" as const) : undefined))
      if (answer === undefined) return CLOSED
      if (answer !== "later") {
        const open = LeanTrust.opens(answer, local === true || LeanTrust.sameMachine(client.url))
        // [lean] the content first, then the question: an open answer counts only for what was there before it
        if (open && take && content === undefined && answer.settings.trust.enabled)
          return read(true, end, take, await take())
        return {
          open,
          ...(answer.question && { question: answer.question }),
          ...(content !== undefined && { content }),
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  const notify = () => listeners.forEach((listener) => listener())
  return {
    async ask(fresh = false, take) {
      const kept = late
      late = undefined
      if (kept) {
        used = key(kept)
        return kept
      }
      used = key(CLOSED)
      const reading = read(fresh, Date.now() + PATIENCE, take)
      const timer = Promise.withResolvers<undefined>()
      const timeout = setTimeout(() => timer.resolve(undefined), PATIENCE)
      const answer = await Promise.race([reading, timer.promise]).finally(() => clearTimeout(timeout))
      if (answer) {
        used = key(answer)
        return answer
      }
      void reading.then((answer) => {
        if (key(answer) === used) return
        late = answer
        notify()
      })
      return CLOSED
    },
    subscribe(listener) {
      const check = () => {
        // Nothing of a project was there to load, so nobody asked.
        if (used === undefined) return
        void read(false, 0).then((answer) => {
          if (listeners.has(listener) && key(answer) !== used) listener()
        })
      }
      listeners.add(listener)
      const off = (["config.updated", "plugin.updated", "server.connected"] as const).map((type) =>
        client.event.on(type, check),
      )
      return () => {
        listeners.delete(listener)
        off.forEach((stop) => stop())
      }
    },
  }
}

function unavailable(error: unknown) {
  return typeof error === "object" && error !== null && "type" in error && error.type === "rpc.unavailable"
}

export interface LocalPluginDirectories {
  readonly directories: readonly string[]
  /** [lean] the project, and those of the folders that wait for a yes to it */
  readonly project: { readonly root: string; readonly directories: readonly string[] }
}

/** Whether a plugin that the engine runs comes from the project, or from files that its question names. */
export function theirs(target: string, local: LocalPluginDirectories, question: LeanTrust.Question | undefined) {
  if (own(target, local)) return false
  if (
    [local.project.root, ...local.project.directories.map((item) => path.dirname(item))].some((item) =>
      contains(item, target),
    )
  )
    return true
  if (!question) return false
  const name = LeanTrust.clean(
    path.normalize(contains(question.project, target) ? path.relative(question.project, target) : target),
  )
  return question.files.some((file) => file.startsWith(name))
}

/** More entries than the engine checks: it gives no yes to such a project. */
const LIMIT = 10_000

/** [lean] one value for all that is in these files and folders; `watch` is armed on each folder before it is read */
export async function contentOf(roots: readonly string[], watch: (target: string) => Promise<void>) {
  const found: string[] = []
  const walk = async (root: string, item: string, above: ReadonlySet<string>): Promise<void> => {
    if (found.length >= LIMIT) return
    const info = await stat(item).catch(() => undefined)
    const real = info && (await realpath(item).catch(() => item))
    if (info?.isFile()) {
      const hash = await readFile(item).then(Hash.sha256, () => "unreadable")
      return void found.push(`${item}\0${real}\0${hash}`)
    }
    if (!info?.isDirectory()) return void found.push(`${item}\0${info ? "special" : "missing"}`)
    found.push(`${item}\0${real}`)
    // A link may lead back to a folder above it.
    if (above.has(real!)) return
    await watch(item)
    for (const entry of (await readdir(item, { withFileTypes: true }).catch(() => [])).toSorted((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      const next = path.join(item, entry.name)
      if (entry.name === "node_modules" && installed(root, item)) continue
      if (entry.isSymbolicLink()) await watch(next)
      await walk(root, next, new Set([...above, real!]))
    }
  }
  for (const root of roots) await walk(root, root, new Set())
  return found.join("\n")
}

/** Where a package manager puts what it installed, which a yes does not cover: a settings folder or one plugin. */
function installed(root: string, directory: string) {
  if (directory === root) return true
  const parts = path.relative(root, directory).split(path.sep)
  return parts.length === 2 && (parts[0] === "plugin" || parts[0] === "plugins")
}

/** Whether a plugin lies in the user's own folder. */
export function own(target: string, local: LocalPluginDirectories) {
  return local.directories.some((item) => !local.project.directories.includes(item) && contains(item, target))
}

/** [lean] the local plugin folders, with those that wait for a yes named apart */
export async function splitPluginDirectories(
  cwd: string,
  config: string,
  home: string,
): Promise<LocalPluginDirectories> {
  const directories = await localPluginDirectories(cwd, config)
  const parents = directories.map((directory) => path.dirname(directory))
  const foreign = await foreignDirectories(parents, config, home)
  return {
    directories,
    project: {
      root: await localProjectDirectory(cwd),
      directories: directories.filter((_, index) => foreign.includes(parents[index]!)),
    },
  }
}

export async function localPluginDirectories(cwd: string, configDirectory: string) {
  const projectDirectory = await localProjectDirectory(cwd)
  const projectConfig = path.join(projectDirectory, ".vaxon")
  const directories = [configDirectory, ...projectConfigDirectories(projectDirectory, cwd)]
  const exists = await Promise.all(
    directories.map(async (directory) => {
      if (directory === configDirectory || directory === projectConfig) return true
      return await stat(directory).then(
        (info) => info.isDirectory(),
        (error) => (isMissingPath(error) ? false : Promise.reject(error)),
      )
    }),
  )
  return directories.filter((_, index) => exists[index]).map((directory) => path.join(directory, "plugins"))
}

export async function discoverPluginTargets(directories: readonly string[]) {
  return (
    await Promise.all(
      directories.map(async (directory) => {
        const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
          if (isMissingPath(error)) return []
          return Promise.reject(error)
        })
        return (
          await Promise.all(
            entries
              .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
              .sort((a, b) => a.name.localeCompare(b.name))
              .map(async (entry): Promise<string | undefined> => {
                const plugin = path.join(directory, entry.name)
                const isDirectory =
                  entry.isDirectory() ||
                  (await stat(plugin).then(
                    (info) => info.isDirectory(),
                    (error) => (isMissingPath(error) ? false : Promise.reject(error)),
                  ))
                if (!isDirectory) return undefined
                return plugin
              }),
          )
        ).filter((entry): entry is string => entry !== undefined)
      }),
    )
  ).flat()
}

export function mergePluginTargets<const Target extends { readonly entry: string | { readonly package: string } }>(
  targets: readonly Target[],
  directory: string,
) {
  return [
    ...targets
      .reduce((result, target) => {
        const value = typeof target.entry === "string" ? target.entry : target.entry.package
        return result.set(localSource(value, directory)?.href ?? value, target)
      }, new Map<string, Target>())
      .values(),
  ]
}
