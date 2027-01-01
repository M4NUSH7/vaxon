export * as ConfigTrust from "./trust.js"

import { LeanAgentFile } from "@vaxon/lean/agent-file"
import { LeanAgentRules } from "@vaxon/lean/agents/rules"
import { LeanTrust } from "@vaxon/lean/trust/index"
import type { Document } from "@vaxon/schema/config"
import { Flock } from "@vaxon/util/flock"
import { FSUtil } from "@vaxon/util/fs-util"
import { Global } from "@vaxon/util/global"
import { Hash } from "@vaxon/util/hash"
import { Context, Effect, Option, Schema, Semaphore } from "effect"
import { existsSync, readFileSync } from "node:fs"
import { parse } from "jsonc-parser"
import path from "path"
import { fileURLToPath } from "url"
import { LeanGit } from "../lean-git.js"
import { Location } from "../location.js"
import { ConfigDiscovery } from "./discovery.js"
import { LeanSwap } from "./lean-swap.js"
import { ConfigMarkdown } from "./markdown.js"
import { ConfigNormalize } from "./normalize.js"

/** The settings of a project as they are on disk now. */
export interface Project {
  /** Its settings files and `.vaxon` folders that exist. */
  readonly files: readonly string[]
  readonly roots: readonly string[]
  readonly documents: readonly Document[]
  /** Files whose content the settings take in with `{file:...}`. */
  readonly references: ReadonlySet<string>
  /** The text of each settings file that was parsed, so that exactly this text gets the yes. */
  readonly texts: ReadonlyMap<string, string>
}

/** Digests by file; a file in the project has its path below it, so that a worktree gives the same hash. */
export interface Snapshot {
  readonly digests: ReadonlyMap<string, string>
  readonly files: LeanTrust.Loaded["files"]
  /** What the files of `{file:...}` hold, by path; it is never shown. */
  readonly contents: ReadonlyMap<string, string>
  readonly hash: string
  /** What `.git/config` names, in a project without settings; it is undefined when nothing there needs a yes. */
  readonly programs?: LeanGit.Programs
}

/** More files than this are not read: such a project cannot be trusted, and its settings stay out. */
const LIMIT = 10_000
/** What makes a path a pattern. */
const MAGIC = /[*?[{]|[!+@]\(/
/** A pattern that stands for more texts than this is not scanned. */
const SPELLINGS = 1_000
/** Approved versions kept for one project. */
const KEPT = 50
/** Marks the digests of program lines, which are no files. */
const PROGRAM = "git-program:"

const Answers = Schema.Record(Schema.String, Schema.Array(Schema.String))
const decodeAnswers = Schema.decodeUnknownOption(Schema.fromJsonString(Answers))
// One file for all open projects of this process; a lock file keeps other processes out.
const writing = Semaphore.makeUnsafe(1)
/** A lock whose process ended is taken over after the first time; nobody waits longer than the second. */
const LOCK = { staleMs: 10_000, timeoutMs: 30_000, baseDelayMs: 20, maxDelayMs: 200 }

/** Whether Windows looks for this path on another computer or device: opening it can send the login of the user there. */
export const isNetwork = (item: string, platform: NodeJS.Platform = process.platform) =>
  platform === "win32" && [item, path.win32.resolve(item)].some((form) => /^[\\/](?:[\\/]|\?\?[\\/])/.test(form))

/** What counts as a network path. Tests put a stand-in here, because only Windows has them. */
export const Network = Context.Reference<(item: string) => boolean>("@vaxon/Config/Network", {
  defaultValue: () => (item) => isNetwork(item),
})

export const make = Effect.fn("ConfigTrust.make")(function* () {
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const location = yield* Location.Service
  const file = path.join(global.data, "trust.json")
  const home = yield* fs.resolve(global.home)
  const config = yield* fs.resolve(global.config)
  const start = yield* fs.resolve(location.directory)
  const project = yield* fs.resolve(location.project.directory)
  const isRemote = yield* Network

  /** A project may itself lie on a share: that was opened by the user, so its own files are no network path. */
  const inside = (item: string) =>
    [location.directory, location.project.directory, start, project].some((root) => FSUtil.contains(root, item))
  const remote = (item: string) => {
    const resolved = path.resolve(item)
    return isRemote(resolved) ? !inside(resolved) : isRemote(item)
  }

  /** The user's own folders are never asked about: the settings folder, and what lies directly in the home folder. */
  const own = Effect.fnUntraced(function* (item: string) {
    const parent = yield* fs.resolve(path.dirname(item))
    return parent === home || FSUtil.contains(config, path.join(parent, path.basename(item)))
  })

  const key = (item: string) => {
    const real = FSUtil.contains(location.directory, item)
      ? path.join(start, path.relative(location.directory, item))
      : item
    return FSUtil.contains(project, real) ? `./${path.relative(project, real).replaceAll("\\", "/")}` : real
  }
  const seal = (digests: ReadonlyMap<string, string>) =>
    Hash.sha256(JSON.stringify([...digests].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))))

  /**
   * An absolute pattern may cover a whole drive, so only one inside the project is scanned. Of any other the hash has the
   * text, with the settings file, and not the files.
   */
  const scannable = Effect.fnUntraced(function* (pattern: string) {
    const forms = spellings(pattern.replaceAll(path.sep, "/"))
    if (!forms || forms.some((form) => form.includes("..") || remote(form))) return false
    const parts = pattern.replaceAll("\\", "/").split("/")
    const base = parts
      .slice(
        0,
        parts.findIndex((part) => MAGIC.test(part)),
      )
      .join("/")
    // A folder that cannot be resolved, such as one below a file, has nothing to scan.
    const real = yield* fs.resolve(base || path.parse(pattern).root).pipe(Effect.catchDefect(() => Effect.undefined))
    return real !== undefined && FSUtil.contains(project, real)
  })

  /** The files of a relative instruction: a pattern is scanned only inside the project, a file named in full may be above. */
  const relative = Effect.fnUntraced(function* (pattern: string) {
    const forms = spellings(pattern)
    if (!forms || forms.some((form) => /^(?:[\\/]|[a-z]:)/i.test(form))) return []
    if (!forms.some((form) => form.includes(".."))) return yield* fs.globUp(pattern, start, project)
    const up = /^(?:\.\.?[\\/]+)*/.exec(pattern)![0]
    const rest = pattern.slice(up.length)
    const pure = spellings(rest)?.every((form) => !form.includes("..")) === true
    const found: string[] = []
    for (let folder = start; ; folder = path.dirname(folder)) {
      const base = path.resolve(folder, up)
      const item = path.join(base, rest)
      if (!MAGIC.test(rest)) {
        if (!remote(item) && (yield* fs.isFile(item))) found.push(item)
      } else if (pure && (yield* scannable(item))) {
        const scan = fs.scan(rest, { cwd: base, absolute: true, include: "file", dot: true })
        found.push(...(yield* scan.pipe(Effect.orElseSucceed(() => [] as string[]))))
      }
      if (folder === project || folder === path.dirname(folder)) return found
    }
  })

  /** Local files and folders that the settings name; what their code imports from elsewhere is not known. */
  const targets = Effect.fnUntraced(function* (documents: readonly Document[]) {
    const plugins = documents.flatMap((document) =>
      (document.info.plugins ?? []).flatMap((plugin) => {
        const name = typeof plugin === "string" ? plugin : plugin.package
        if (name.startsWith("file://")) return local(name)
        const directory = document.path ? path.dirname(document.path) : location.directory
        if (name.startsWith("./") || name.startsWith("../")) return [path.resolve(directory, name)]
        const expanded = FSUtil.expandHome(name, global.home)
        return path.isAbsolute(expanded) ? [expanded] : []
      }),
    )
    const names = new Set(documents.flatMap((document) => document.info.instructions ?? []))
    const instructions = yield* Effect.forEach(names, (name) => {
      if (/^https?:/i.test(name)) return Effect.succeed([])
      const expanded = FSUtil.expandHome(name, global.home)
      const found = Effect.gen(function* () {
        if (!path.isAbsolute(expanded)) return yield* relative(expanded)
        if (remote(expanded)) return []
        if (!MAGIC.test(expanded)) return (yield* fs.isFile(expanded)) ? [expanded] : []
        if (!(yield* scannable(expanded))) return []
        const literal = yield* fs.isDir(path.dirname(expanded))
        return yield* fs.scan(literal ? path.basename(expanded) : expanded.replaceAll(path.sep, "/"), {
          absolute: true,
          include: "file",
          dot: true,
          ...(literal ? { cwd: path.dirname(expanded) } : {}),
        })
      })
      return found.pipe(Effect.orElseSucceed(() => [] as string[]))
    })
    const skills = documents.flatMap((document) =>
      (document.info.skills ?? []).flatMap((name) =>
        /^https?:/i.test(name) ? [] : [path.resolve(location.directory, FSUtil.expandHome(name, global.home))],
      ),
    )
    // The hash has the text of a network path, with the settings file; nobody looks there before the yes.
    const near = (items: readonly string[]) => items.filter((item) => !remote(item))
    return { plugins: near(plugins), skills: near(skills), instructions: instructions.flat() }
  })

  /** Its hash is `UNCHECKED` when there is too much to read, or a program setting that could not be read. */
  const snapshot = Effect.fn("ConfigTrust.snapshot")(function* (input: Project) {
    const digests = new Map<string, string>()
    const files: { root: string; file: string }[] = []
    const contents = new Map<string, string>()
    const seen = new Set<string>()
    let left = LIMIT

    const add = Effect.fnUntraced(function* (item: string) {
      if (digests.has(key(item)) && (contents.has(item) || !input.references.has(item))) return
      left--
      const text = input.texts.get(item)
      if (text !== undefined) return void digests.set(key(item), Hash.sha256(text))
      const digest = yield* fs.readFile(item).pipe(
        Effect.map((content) => {
          if (input.references.has(item)) contents.set(item, Buffer.from(content).toString("utf8"))
          return Hash.sha256(Buffer.from(content))
        }),
        // It cannot be loaded either. When that changes, the hash does.
        Effect.orElseSucceed(() => "unreadable"),
      )
      digests.set(key(item), digest)
    })
    const walk = (root: string, item: string, skip = nothing): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (left <= 0) return
        const info = Option.getOrUndefined(yield* fs.stat(item).pipe(Effect.option))
        if (info?.type === "File") {
          files.push({ root, file: item })
          return yield* add(item)
        }
        if (info?.type !== "Directory") {
          // A link without a target, a pipe or a socket: named, never read.
          digests.set(key(item), info?.type ?? "missing")
          return
        }
        // A link may lead back to a folder above it.
        const target = yield* fs.resolve(item)
        const real = `${root}\0${target}`
        // Its files are checked where they were found first; which folder this name leads to counts as well.
        if (seen.has(real)) {
          files.push({ root, file: item })
          return void digests.set(key(item), `link to ${key(target)}`)
        }
        seen.add(real)
        const names = yield* fs.readDirectory(item).pipe(Effect.orElseSucceed(() => [] as string[]))
        for (const name of names.toSorted()) {
          left--
          if (skip(root, item, name)) continue
          yield* walk(root, path.join(item, name), skip)
        }
      })

    for (const item of input.files) {
      files.push({ root: path.dirname(item), file: item })
      yield* add(item)
    }
    for (const root of input.roots) yield* walk(root, root)
    const found = yield* targets(input.documents)
    for (const item of found.plugins) yield* walk(item, item, installed)
    for (const item of found.skills) yield* walk(item, item, unseen)
    for (const item of [...found.instructions, ...input.references]) {
      if (left > 0 && (yield* fs.isFile(item))) yield* add(item)
      else digests.set(key(item), "missing")
    }
    const named = input.files.length || input.roots.length ? undefined : LeanGit.programs(location.project.directory)
    const programs = named && (named.lines.length || named.unread) ? named : undefined
    programs?.lines.forEach((item, index) => digests.set(`${PROGRAM}${index}`, item.setting))
    if (programs?.unread) digests.set(`${PROGRAM}unread`, "")
    const unchecked = left <= 0 || programs?.unread
    const hash = unchecked ? LeanTrust.UNCHECKED : programs ? LeanGit.programsHash(programs.lines) : seal(digests)
    return { digests, files, contents, hash, programs } satisfies Snapshot
  })

  const answers = fs.readFileStringSafe(file).pipe(
    Effect.map((text) => Option.getOrElse(decodeAnswers(text ?? "{}"), () => ({}) as typeof Answers.Type)),
    Effect.orElseSucceed(() => ({}) as typeof Answers.Type),
  )
  const of = (all: typeof Answers.Type, name: string) => (Object.hasOwn(all, name) ? all[name]! : [])

  const locked = Effect.acquireRelease(
    Effect.tryPromise({
      try: (signal) => Flock.acquire(file, { ...LOCK, dir: path.join(global.data, "locks"), signal }),
      catch: (cause) => new FSUtil.FileSystemError({ method: "trust.lock", cause }),
    }),
    (lease) => Effect.promise(() => lease.release().catch(() => undefined)),
  )

  /** The texts of the settings, with what each variable and file in them stands for. */
  const texts = (input: Project, contents: Snapshot["contents"]) =>
    [...input.texts].map(([item, text]) => ({
      text,
      value: (token: string) => {
        const { variable, file } = LeanTrust.reference(token)
        if (variable !== undefined) return process.env[variable] || ""
        const from = referred(item, file!)
        return (contents.get(from) ?? input.texts.get(from) ?? "").trim()
      },
    }))
  /** The file that a `{file:...}` of these settings leads to. */
  const referred = (item: string, written: string) =>
    path.resolve(
      path.dirname(item),
      FSUtil.expandHome(
        written.replace(/\{env:([^}]+)\}/g, (_, name: string) => process.env[name] || ""),
        Global.Path.home,
      ),
    )
  /** The files of a question: those of packages last, and a file whose path holds a variable as it is written. */
  const listed = (input: Project, current: Snapshot) => {
    const walked = new Set(current.files.map((item) => key(item.file)))
    const written = new Map(
      [...input.texts].flatMap(([item, text]) =>
        LeanTrust.references(text).flatMap(({ file }) => {
          if (!file?.includes("{env:")) return []
          const name = key(referred(item, file))
          return walked.has(name) ? [] : [[name, file] as const]
        }),
      ),
    )
    const names = [...current.digests.keys()]
      .map((name) => LeanTrust.clean(path.normalize(written.get(name) ?? name)))
      .toSorted()
    const packaged = (name: string) => name.split(path.sep).includes("node_modules")
    return [...names.filter((name) => !packaged(name)), ...names.filter(packaged)]
  }

  /** What the user's own files say, lowest priority first; a file that cannot be read says nothing. */
  const said = (): readonly LeanTrust.Said[] => {
    const inside = (folder: string) => ConfigDiscovery.names.map((name) => path.join(folder, name))
    const atHome = FSUtil.contains(global.home, location.directory)
    const read = (item: string) => {
      try {
        return readFileSync(item, "utf8")
      } catch {
        return undefined
      }
    }
    const from = (item: string | undefined, text = item && read(item)) => {
      if (!text) return []
      const value = text.replace(/\{file:((?:\{env:[^}]+\}|[^}])+)\}|\{env:([^}]+)\}/g, (token) => {
        const { variable, file } = LeanTrust.reference(token)
        if (variable !== undefined) return process.env[variable] || ""
        const content = read(referred(item ?? path.join(location.directory, "vaxon.json"), file!))
        return JSON.stringify((content ?? "").trim()).slice(1, -1)
      })
      const result = ConfigNormalize.normalize(parse(value, [], { allowTrailingComma: true }))
      return result.type === "normalized" ? [result.encoded as LeanTrust.Said] : []
    }
    const named = process.env.VAXON_CONFIG
    return [
      ...inside(global.config).flatMap((item) => from(item)),
      ...(atHome ? [global.home, path.join(global.home, ".vaxon")].flatMap(inside) : []).flatMap((item) => from(item)),
      ...(named ? from(path.resolve(named)) : []),
      ...from(undefined, process.env.VAXON_CONFIG_CONTENT),
      ...inside(ConfigDiscovery.systemDirectory()).flatMap((item) => from(item)),
    ]
  }

  /** The rules that the agent files of the project set. One that cannot be read loads no agent either. */
  const agentFiles = (files: Snapshot["files"]): NonNullable<LeanTrust.Loaded["agentFiles"]> =>
    files.flatMap(({ root, file }) => {
      const [kind, ...rest] = path.relative(root, file).split(path.sep)
      const extension = path.extname(file)
      if (!["agent", "agents", "mode", "modes"].includes(kind!)) return []
      if (![".md", ".json", ".jsonc"].includes(extension)) return []
      const name = rest.join("/").slice(0, -extension.length)
      try {
        const text = readFileSync(file, "utf8")
        if (extension !== ".md") {
          const decoded = Schema.decodeUnknownOption(LeanAgentFile.AgentFile)(
            parse(text, [], { allowTrailingComma: true }),
          )
          return Option.isSome(decoded) ? [{ name, rules: LeanAgentRules.permissions(decoded.value), lean: true }] : []
        }
        const data = ConfigMarkdown.parseOption(text)?.data
        if (!data) return []
        const result = ConfigNormalize.normalize({ [data.permissions ? "agents" : "agent"]: { [name]: data } })
        if (result.type !== "normalized") return []
        const agents = result.encoded.agents as LeanTrust.Said["agents"]
        return [{ name, rules: agents?.[name]?.permissions ?? [] }]
      } catch {
        return []
      }
    })

  /** Without the id of the tool, a `.lean` with memory counts as the user's own after the yes. */
  const brought = () => {
    const folder = path.join(location.project.directory, ".lean")
    return existsSync(path.join(folder, "memory.db")) && !existsSync(path.join(folder, "id"))
  }

  /** A worktree in the tool's own folder has the answer of the project it was made from. */
  const origin = Effect.gen(function* () {
    const canonical = yield* fs.resolve(location.project.canonical)
    if (canonical === project) return
    return FSUtil.contains(yield* fs.resolve(path.join(global.data, "worktree")), project) ? canonical : undefined
  })

  const source = yield* origin
  /** The answers for this project as they are on disk now. */
  const stored = () => {
    try {
      const all = Option.getOrElse(decodeAnswers(readFileSync(file, "utf8")), () => ({}) as typeof Answers.Type)
      return [...(source === undefined ? [] : of(all, source)), ...of(all, project)]
    } catch {
      return []
    }
  }

  return {
    own,
    /** Whether a `{file:...}` of the project stays unread. A variable goes to no share, not even to that of the project. */
    refuses: (resolved: string, reference: string) =>
      isRemote(resolved) && (reference.includes("{env:") || !inside(resolved)),
    snapshot,
    approved: Effect.fn("ConfigTrust.approved")(function* (hash: string) {
      if (hash === LeanTrust.UNCHECKED) return false
      const all = yield* answers
      const source = yield* origin
      return of(all, project).includes(hash) || (source !== undefined && of(all, source).includes(hash))
    }),
    approve: Effect.fn("ConfigTrust.approve")(
      function* (hash: string) {
        if (hash === LeanTrust.UNCHECKED) return yield* Effect.die(new Error("too many files to check"))
        yield* locked
        const all = yield* answers
        const next = { ...all, [project]: [...of(all, project).filter((item) => item !== hash), hash].slice(-KEPT) }
        const temporary = `${file}.${crypto.randomUUID()}.tmp`
        yield* fs.writeWithDirs(temporary, JSON.stringify(next, null, 2), 0o600).pipe(
          Effect.andThen(LeanSwap.swap(fs, temporary, file)),
          Effect.onError(() => fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
        )
      },
      Effect.scoped,
      writing.withPermit,
    ),
    /** The hash to approve once the tool itself wrote one settings file, whatever else happens to the folder meanwhile. */
    after: (before: Snapshot, item: string, text: string) => {
      const given = stored()
      // One of them again, which changes nothing: the written settings get their own question.
      if (given.length && given.every((hash) => hash.startsWith(LeanTrust.PROGRAMS))) return given.at(-1)!
      const files = [...before.digests].filter(([name]) => !name.startsWith(PROGRAM))
      return seal(new Map(files).set(key(item), Hash.sha256(text)))
    },
    question: (input: Project, current: Snapshot, changed: boolean): LeanTrust.Question => ({
      hash: current.hash,
      project: location.project.directory,
      ...(current.programs
        ? {
            programs: true,
            files: [".git/config"],
            starts: [
              ...(current.programs.unread ? [LeanTrust.UNREAD] : []),
              ...current.programs.lines.map((item) =>
                LeanTrust.clean(`Runs ${item.setting} of .git/config: ${item.value}`),
              ),
            ],
          }
        : current.hash === LeanTrust.UNCHECKED
          ? { files: [], starts: [] }
          : {
              files: listed(input, current),
              starts: LeanTrust.describe(location.project.directory, {
                documents: input.documents,
                files: current.files,
                texts: texts(input, current.contents),
                user: said(),
                agentFiles: agentFiles(current.files),
                memory: brought(),
              }),
            }),
      changed,
    }),
    /** No tool of a model may write the answer. A shell command or another program of the user still can. */
    policies: [...new Set([file, path.join(yield* fs.resolve(global.data), "trust.json")])].map((item) => ({
      action: "tool.use" as const,
      effect: "deny" as const,
      resource: `edit:${process.platform === "win32" ? item.replaceAll("\\", "/") : item}`,
    })),
  }
})

export type Trust = Effect.Success<ReturnType<typeof make>>

/** The texts that the braces of a pattern stand for, without the marks that can hide a dot; undefined when that is not clear. */
function spellings(pattern: string) {
  if (/[{}]/.test(pattern) && pattern.includes("\\")) return
  const forms = [pattern]
  for (let index = 0; index < forms.length; ) {
    const group = /\{([^{}]*,[^{}]*)\}/.exec(forms[index]!)
    if (!group) {
      if (/[{}]/.test(forms[index]!)) return
      index++
      continue
    }
    const before = forms[index]!.slice(0, group.index)
    const after = forms[index]!.slice(group.index + group[0].length)
    forms.splice(index, 1, ...group[1]!.split(",").map((part) => before + part + after))
    if (forms.length > SPELLINGS) return
  }
  return forms.map((form) => form.replace(/[\\[\]]/g, ""))
}

/** The path of a `file:` address; none for one with a host or an encoded separator, which nothing can load either. */
function local(address: string) {
  try {
    return [fileURLToPath(address)]
  } catch {
    return []
  }
}

/** The tool installs packages only into its cache, so all that lies in a settings folder is the project's and is hashed. */
function nothing(_root: string, _directory: string, _name: string) {
  return false
}

/** What a package manager puts next to the package.json of a plugin that the settings name in another folder. */
function installed(root: string, directory: string, name: string) {
  return name === "node_modules" && directory === root
}

/** What the scan for skills never looks at. */
function unseen(_root: string, _directory: string, name: string) {
  return name.startsWith(".") || FSUtil.ignoredDirectories.includes(name)
}
