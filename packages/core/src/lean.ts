export * as Lean from "./lean.js"

import { LeanRuntime } from "@vaxon/lean/runtime"
import { LeanSettings } from "@vaxon/lean/settings"
import { Document, Event, type Entry } from "@vaxon/schema/config"
import { makeLocationNode } from "@vaxon/util/effect/app-node"
import { FSUtil } from "@vaxon/util/fs-util"
import { Global } from "@vaxon/util/global"
import path from "path"
import { Context, Effect, Layer, Stream } from "effect"
import { Bus } from "./bus.js"
import { ConfigDiscovery } from "./config/discovery.js"
import { Config } from "./config.js"
import { Location } from "./location.js"

export class Service extends Context.Service<Service, LeanRuntime.Runtime>()("@vaxon/Lean") {}

// [SOT:seam:lean] one runtime of the lean features per open project folder
const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const bus = yield* Bus.Service
    // One spelling, so that a link or a short name on Windows does not make a user's file look like a project's.
    const named = process.env.VAXON_CONFIG
    const own = yield* Effect.forEach(
      [global.config, ConfigDiscovery.systemDirectory(), ...(named ? [path.resolve(named)] : [])],
      (item) => fs.resolve(item).pipe(Effect.orElseSucceed(() => path.resolve(item))),
    )
    const source = Effect.fnUntraced(function* (document: Document, broken: boolean) {
      const file = document.path
      const real = file && (yield* fs.resolve(file).pipe(Effect.orElseSucceed(() => file)))
      // Settings without a file come from the start of the tool or from an organization, never from a project.
      const user = !real || own.some((item) => FSUtil.contains(item, real))
      return {
        scope: user ? "user" : "project",
        value: document.info.lean,
        providers: Object.keys(document.info.providers ?? {}),
        ...(file ? { path: file } : {}),
        ...(broken ? { broken } : {}),
      } satisfies LeanSettings.Source
    })
    const settingsFile = Effect.fnUntraced(function* (target: LeanSettings.Source["scope"]) {
      const directory = target === "user" ? global.config : location.project.directory
      const files = ConfigDiscovery.names.map((name) => path.join(directory, name))
      return (yield* Effect.filter(files, fs.isFile)).at(-1) ?? path.join(directory, "vaxon.jsonc")
    })
    const runtime = yield* LeanRuntime.make({
      folders: {
        project: location.project.directory,
        lean: path.join(location.project.directory, ".lean"),
        data: global.data,
      },
      sources: Effect.gen(function* () {
        const { entries, broken } = yield* config.files?.() ??
          Effect.map(config.entries(), (entries) => ({ entries, broken: new Set<string>() }))
        const documents = entries.filter((entry: Entry): entry is Document => entry.type === "document")
        return yield* Effect.forEach(documents, (item) =>
          source(item, item.path !== undefined && broken.has(item.path)),
        )
      }),
      write: Effect.fnUntraced(function* (target, setting, value) {
        const file = yield* settingsFile(target)
        const text = (yield* fs.readFileStringSafe(file)) ?? "{}\n"
        yield* fs.writeWithDirs(file, LeanSettings.edit(text, setting, value))
        yield* config.reload?.() ?? Effect.void
      }),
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
