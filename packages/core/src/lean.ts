export * as Lean from "./lean.js"

import { LeanRuntime } from "@vaxon/lean/runtime"
import { LeanSettings } from "@vaxon/lean/settings"
import { Document, Event, type Entry } from "@vaxon/schema/config"
import { makeLocationNode } from "@vaxon/util/effect/app-node"
import { FSUtil } from "@vaxon/util/fs-util"
import { Global } from "@vaxon/util/global"
import { parse } from "jsonc-parser"
import path from "path"
import { Context, Effect, Layer, Option, Schema, Stream } from "effect"
import { Bus } from "./bus.js"
import { ConfigDiscovery } from "./config/discovery.js"
import { LeanSwap } from "./config/lean-swap.js"
import { ConfigVariable } from "./config/variable.js"
import { Config } from "./config.js"
import { Location } from "./location.js"
import { ModelsDev } from "./models-dev.js"

export class Service extends Context.Service<Service, LeanRuntime.Runtime>()("@vaxon/Lean") {}

/** Tells the settings files of the user from those of a project. */
const owner = Effect.fnUntraced(function* (fs: FSUtil.Interface, config: string) {
  // Only the folder in one spelling: a file that is a link belongs to whoever put the link there.
  const place = (file: string) =>
    Effect.map(fs.resolve(path.dirname(file)), (folder) => path.join(folder, path.basename(file)))
  const named = process.env.VAXON_CONFIG
  const own = [
    ...(yield* Effect.forEach([config, ConfigDiscovery.systemDirectory()], (folder) =>
      fs.resolve(folder).pipe(Effect.orElseSucceed(() => path.resolve(folder))),
    )),
    ...(named ? [yield* place(path.resolve(named))] : []),
  ]
  // Settings without a file come from the start of the tool or from an organization, never from a project.
  return (file: string | undefined, name: string | undefined) =>
    file === undefined || name !== undefined
      ? Effect.succeed(true)
      : Effect.map(place(file), (real) => own.some((item) => FSUtil.contains(item, real)))
})

const altered = <A extends object>(value: A, change: Partial<A>): A =>
  Object.assign(Object.create(Object.getPrototypeOf(value)), value, change)

/** Leaves out a project's prices for providers the user has, because the money limits rest on them; not with all off. */
export const priced = Effect.fn("Lean.priced")(function* (config: Config.Interface) {
  const lean = Option.getOrUndefined(yield* Effect.serviceOption(Service))
  const catalog = Option.getOrUndefined(yield* Effect.serviceOption(ModelsDev.Service))
  if (!lean) return config
  const isOwn = yield* owner(yield* FSUtil.Service, (yield* Global.Service).config)
  const entries = Effect.fnUntraced(function* () {
    const all = yield* config.entries()
    // The settings that switch a feature on arrive with the same event.
    yield* lean.refresh
    if (!LeanSettings.anyEnabled(lean.settings())) return all
    const names = config.files && (yield* config.files()).names
    const theirs = new Set(
      yield* Effect.filter(all, (entry) => Effect.map(isOwn(entry.path, names?.get(entry)), (own) => !own)),
    )
    const known = new Set([
      ...(catalog ? (yield* catalog.get()).map((item): string => item.info.id) : []),
      ...all.flatMap((entry) =>
        entry.type === "document" && !theirs.has(entry) ? Object.keys(entry.info.providers ?? {}) : [],
      ),
    ])
    return all.map((entry) => {
      if (entry.type !== "document" || !theirs.has(entry) || !entry.info.providers) return entry
      const providers = Object.entries(entry.info.providers).map(([id, provider]) => {
        if (!provider.models || ![id, provider.canonical ?? id].some((item) => known.has(item))) return [id, provider]
        const models = Object.entries(provider.models).map(([id, model]) => [id, altered(model, { cost: undefined })])
        return [id, altered(provider, { models: Object.fromEntries(models) })]
      })
      return altered(entry, { info: altered(entry.info, { providers: Object.fromEntries(providers) }) })
    })
  })
  return { ...config, entries } satisfies Config.Interface
})

/** Another program changed the file between reading and writing it. */
class ChangedError extends Schema.TaggedError<ChangedError>()("Lean.ChangedError", { message: Schema.String }) {}

const ATTEMPTS = 20

/** Changes the text of a file, again from the start when another program wrote it meanwhile. `keep` runs each write. */
export const change = Effect.fn("Lean.change")(function* <E, R, E2 = never, R2 = never>(
  fs: FSUtil.Interface,
  file: string,
  edit: (text: string) => Effect.Effect<string, E, R>,
  keep: <E, R>(text: string, write: Effect.Effect<void, E, R>) => Effect.Effect<void, E | E2, R | R2> = (_, write) =>
    write,
) {
  // A link stays one: the file it leads to is replaced.
  const real = yield* fs.resolve(file)
  const read = Effect.gen(function* () {
    const text = yield* fs.readFileStringSafe(real)
    if (text === undefined && (yield* fs.isFile(real))) return yield* Effect.fail(new Error(`${file} cannot be read`))
    return text
  })
  const once = Effect.gen(function* () {
    const before = yield* read
    const next = yield* edit(before ?? "{}\n")
    if (next === before) return
    const temporary = `${real}.${crypto.randomUUID()}.tmp`
    const mode = before === undefined ? undefined : (yield* fs.stat(real)).mode & 0o777
    const write = Effect.gen(function* () {
      yield* fs.ensureDir(path.dirname(real))
      yield* fs.writeFileString(temporary, next, { mode })
      if (mode !== undefined) yield* fs.chmod(temporary, mode)
      const same = Effect.gen(function* () {
        if ((yield* read) !== before)
          return yield* new ChangedError({ message: `Another program keeps changing ${file}. Try again` })
      })
      yield* LeanSwap.swap(fs, temporary, real, same)
    }).pipe(Effect.onError(() => fs.remove(temporary, { force: true }).pipe(Effect.ignore)))
    yield* keep(next, write)
  })
  yield* once.pipe(Effect.retry({ times: ATTEMPTS, while: (error) => error instanceof ChangedError }))
})

// [SOT:seam:lean] one runtime of the lean features per open project folder
const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const bus = yield* Bus.Service
    const isOwn = yield* owner(fs, global.config)
    const written = Effect.fnUntraced(function* (
      value: unknown,
      file: string | undefined,
      name: string | undefined,
      user: boolean,
    ) {
      if (value === undefined) return
      const text = file
        ? yield* fs.readFileStringSafe(file).pipe(Effect.orElseSucceed(() => undefined))
        : name === "VAXON_CONFIG_CONTENT"
          ? process.env.VAXON_CONFIG_CONTENT
          : undefined
      if (text === undefined) return
      const { tokens, ...section } = LeanSettings.written(text, value)
      // A project's file may have changed since the yes, so nothing that it refers to is read here.
      if (!user) return section
      const hidden = yield* Effect.forEach(tokens, (token) => {
        const from = { text: `["${token}"]` }
        return ConfigVariable.substitute(
          file
            ? { ...from, type: "path", path: file }
            : { ...from, type: "virtual", source: "VAXON_CONFIG_CONTENT", dir: location.directory },
        ).pipe(
          Effect.provideService(FSUtil.Service, fs),
          Effect.map((text) => {
            const values: unknown = parse(text)
            return Array.isArray(values) ? values.map((value) => ({ token, value: String(value) })) : []
          }),
        )
      })
      return { ...section, hidden: [...section.hidden, ...hidden.flat()] }
    })
    const source = Effect.fnUntraced(function* (
      document: Document,
      name: string | undefined,
      broken: ReadonlySet<string>,
    ) {
      const file = document.path
      const called = file ?? name
      const user = yield* isOwn(file, name)
      return {
        scope: user ? "user" : "project",
        value: document.info.lean,
        ...(yield* written(document.info.lean, file, name, user)),
        providers: Object.keys(document.info.providers ?? {}),
        ...(called ? { path: called } : {}),
        ...(called && broken.has(called) ? { broken: true } : {}),
      } satisfies LeanSettings.Source
    })
    const settingsFile = Effect.fnUntraced(function* (directory: string) {
      const files = ConfigDiscovery.names.map((name) => path.join(directory, name))
      return (yield* Effect.filter(files, fs.isFile)).at(-1) ?? path.join(directory, "vaxon.jsonc")
    })
    const sources = Effect.gen(function* () {
      const { entries, broken, names } = yield* config.files?.() ??
        Effect.map(config.entries(), (entries) => ({ entries, broken: new Set<string>(), names: undefined }))
      const documents = entries.filter((entry: Entry): entry is Document => entry.type === "document")
      return yield* Effect.forEach(documents, (item) => source(item, names?.get(item), broken))
    })
    const runtime = yield* LeanRuntime.make({
      folders: {
        project: location.project.directory,
        lean: path.join(location.project.directory, ".lean"),
        data: global.data,
      },
      sources,
      write: Effect.fnUntraced(function* (target, setting, value) {
        const directory = target === "user" ? global.config : location.project.directory
        const file = yield* Effect.gen(function* () {
          const file = yield* settingsFile(directory)
          const edit = (text: string) =>
            Effect.map(sources, (all) =>
              LeanSettings.edit(
                text,
                setting,
                value,
                all.flatMap((item) => item.hidden ?? []),
              ),
            )
          const trust = target === "project" ? config.trust : undefined
          yield* trust ? change(fs, file, edit, (text, write) => trust.keep(file, text, write)) : change(fs, file, edit)
          return file
        }).pipe(LeanSettings.writing(directory).withPermit)
        yield* config.reload?.() ?? Effect.void
        return file
      }),
      ...(config.trust ? { trust: { question: config.trust.question, allow: config.trust.allow } } : {}),
    })
    yield* bus.subscribe(Event.Updated).pipe(
      Stream.runForEach(() => runtime.refresh),
      Effect.forkScoped({ startImmediately: true }),
    )
    return Service.of(runtime)
  }),
)

/**
 * The variables for a program that also inherits those of this process: its `own`, and each inherited one that has to
 * go as `undefined`, which the spawner deletes. What the user wrote for this program stays.
 */
export const inherited = Effect.fn("Lean.inherited")(function* (
  lean: Pick<LeanRuntime.Runtime, "removing" | "environment">,
  target: "shell" | "mcp",
  own?: Readonly<Record<string, string | undefined>>,
) {
  if (!(yield* lean.removing)) return own
  // On Windows a name in another case is the same variable.
  const spelled = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name)
  const names = new Set(Object.keys(own ?? {}).map(spelled))
  const before = Object.fromEntries(Object.entries(process.env).filter(([name]) => !names.has(spelled(name))))
  const after = yield* lean.environment(target, before)
  const removed = Object.keys(before).filter((name) => after[name] === undefined)
  return { ...own, ...Object.fromEntries(removed.map((name) => [name, undefined])) }
})

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, Config.node, FSUtil.node, Global.node, Location.node],
})
