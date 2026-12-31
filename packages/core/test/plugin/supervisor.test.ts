import { describe, expect } from "bun:test"
import { existsSync } from "fs"
import path from "path"
import { Clock, Deferred, Duration, Effect, Layer, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import type { LanguageModelV3 } from "@ai-sdk/provider"
import { define } from "@vaxon/plugin/effect/plugin"
import { Directory, Document, Info } from "@vaxon/schema/config"
import { AppNodeBuilder } from "@vaxon/core/effect/app-node-builder"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { Global } from "@vaxon/util/global"
import { Npm } from "@vaxon/util/npm"
import { AISDK } from "@vaxon/core/aisdk"
import { Command } from "@vaxon/core/command"
import { Config } from "@vaxon/core/config"
import { ConfigPluginSource } from "@vaxon/core/config/plugin/source"
import { Instance } from "@vaxon/core/instance"
import { LocationServiceMap } from "@vaxon/core/location-services"
import { Location } from "@vaxon/core/location"
import { Model } from "@vaxon/core/model"
import { Plugin } from "@vaxon/core/plugin"
import { Provider } from "@vaxon/core/provider"
import { SdkPlugins } from "@vaxon/core/plugin/sdk"
import { PluginUpdate } from "@vaxon/core/plugin/update"
import { AbsolutePath } from "@vaxon/core/schema"
import { Skill } from "@vaxon/core/skill"
import { Database } from "../../src/database/database"
import { Bus } from "../../src/bus"
import { tempGlobalLayer } from "../fixture/global"
import { Watcher } from "@vaxon/core/filesystem/watcher"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { advance, drain } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { makeLocationServiceMap } from "../fixture/location-service-map"

const id = Plugin.ID.make("account-prompts")

// Host and instance plugins share one ID; each registers a distinct command so the winner is observable.
const greeter = (command: string, plugin: string = id) =>
  define({
    id: plugin,
    effect: (ctx) =>
      ctx.command.transform((editor) => editor.add({ name: command, execute: () => Effect.void })).pipe(Effect.asVoid),
  })

// Every supervisor activation scans the config plugin operations once, so counting scans counts activations.
// While `held` the files of the project changed after their yes, and the scan answers as the real one does then.
const source: { activations: number; operations: ConfigPluginSource.Operation[]; held: boolean } = {
  activations: 0,
  operations: [],
  held: false,
}
const sourceLayer = Layer.succeed(
  ConfigPluginSource.Service,
  ConfigPluginSource.Service.of({
    operations: () =>
      Effect.suspend(() => {
        source.activations++
        return source.held ? Effect.die(new Error("held")) : Effect.succeed(source.operations)
      }),
    changes: () => Stream.never,
  }),
)

// Package checks report `available` after `delay`, and packages in `stays` don't follow updates; updates are recorded
// instead of installed.
// `installing` runs while a missing package installs, which then fails.
const packages = {
  available: false,
  delay: Duration.zero,
  checks: 0,
  stays: [] as string[],
  updated: [] as string[],
  installing: Effect.void as Effect.Effect<void>,
}

const config: { layer: Layer.Layer<Config.Service> | undefined } = { layer: undefined }

const instances = Layer.effect(
  LocationServiceMap.Service,
  Effect.gen(function* () {
    const map = yield* makeLocationServiceMap(
      (ref: Location.Ref) =>
        Instance.layer(ref, {
          discovery: false,
          plugins: [greeter("instance-greet")],
          replacements: config.layer ? [...bindings, Config.node.replace(config.layer)] : bindings,
        }),
      { idleTimeToLive: Duration.infinity },
    )
    const bindings: LayerNode.Replacements = [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      ConfigPluginSource.node.replace(sourceLayer),
      Npm.node.replace(
        Layer.succeed(
          Npm.Service,
          Npm.Service.of({
            add: (pkg) =>
              Effect.andThen(
                Effect.suspend(() => packages.installing),
                Effect.fail(
                  new Npm.InstallFailedError({
                    add: [pkg],
                    dir: "",
                    cause: new Error(`Unexpected Npm.add(${pkg})`),
                  }),
                ),
              ),
            resolve: (name) => Effect.succeed({ directory: "", name }),
            check: () =>
              Effect.sleep(packages.delay).pipe(
                Effect.andThen(Effect.sync(() => packages.checks++)),
                Effect.as(packages.available),
              ),
            update: (pkg) =>
              packages.available
                ? Effect.sync(() => {
                    packages.updated.push(pkg)
                    return { directory: "", name: pkg }
                  })
                : Effect.fail(
                    new Npm.InstallFailedError({
                      add: [pkg],
                      dir: "",
                      cause: new Error(`Unexpected Npm.update(${pkg})`),
                    }),
                  ),
            follows: (pkg) => Effect.succeed(!packages.stays.includes(pkg)),
            reject: () => Effect.succeed(false),
            which: () => Effect.undefined,
          }),
        ),
      ),
      LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
      Instance.node.replace(
        Layer.succeed(Instance.Service, {
          provide: (session) => Effect.provide(map.get(session.location)),
        }),
      ),
    ]
    return map
  }),
)

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SdkPlugins.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    LocationServiceMap.node.replace(instances),
  ]),
)

describe("PluginSupervisor", () => {
  it.live("reports a duplicate plugin ID as a failure without dropping the generation", () =>
    Effect.gen(function* () {
      const sdk = yield* SdkPlugins.Service
      yield* sdk.register(greeter("host-greet"))
      const directory = yield* tmpdirScoped()
      const locations = yield* LocationServiceMap.Service
      const state = yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const commands = yield* Command.Service
        return {
          inventory: yield* plugins.list(),
          host: yield* commands.get("host-greet"),
          instance: yield* commands.get("instance-greet"),
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
      )

      // Earlier boot order wins: the host SDK plugin activates and the instance copy is reported.
      expect(state.inventory.filter((plugin) => plugin.id === id)).toEqual([
        { id, source: { type: "sdk" }, state: { status: "active" }, features: { server: true } },
        {
          id,
          source: { type: "sdk" },
          state: { status: "failed", error: `Duplicate plugin ID: ${id}` },
          features: { server: true },
        },
      ])
      expect(state.host).toBeDefined()
      expect(state.instance).toBeUndefined()
      // Builtins stay active: the duplicate is a plugin failure, not a generation defect.
      expect(
        state.inventory.some((plugin) => plugin.id?.startsWith("vaxon.") && plugin.state.status === "active"),
      ).toBe(true)
    }),
  )

  it.effect("activates the initial generation without waiting for the reload debounce", () =>
    Effect.gen(function* () {
      source.activations = 0
      const directory = yield* tmpdirScoped()
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const commands = yield* Command.Service
        // The TestClock never advances here, so any timer between boot and the first activation would hang this.
        yield* plugins.awaitActivation
        expect(yield* commands.get("instance-greet")).toBeDefined()
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
      )
      expect(source.activations).toBe(1)
    }),
  )

  it.effect("refreshes every 24 hours without adding an immediate reload", () =>
    Effect.gen(function* () {
      source.activations = 0
      const directory = yield* tmpdirScoped()
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        yield* TestClock.adjust("23 hours")
        expect(source.activations).toBe(1)

        yield* TestClock.adjust("1 hour")
        yield* advance(() => source.activations === 2)
        yield* plugins.awaitActivation

        yield* TestClock.adjust("24 hours")
        yield* advance(() => source.activations === 3)
        yield* plugins.awaitActivation
        expect(source.activations).toBe(3)
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
      )
    }),
  )

  it.effect("updates only packages that follow updates, once per check interval", () =>
    Effect.gen(function* () {
      const follows = ["latest-plugin@latest", "ranged-plugin@^1.0.0", "github:acme/branch-plugin#dev"]
      packages.stays = ["plain-plugin", "next-plugin@next", "github:acme/default-plugin"]
      source.operations = [...follows, ...packages.stays].map((target) => ({
        type: "add" as const,
        target,
        options: {},
      }))
      packages.available = true
      packages.updated = []
      const directory = yield* tmpdirScoped()
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        yield* Plugin.Service
        yield* advance(() => packages.updated.length >= follows.length)
        // Each update reloads and checks again; the newer version is still reported but isn't installed twice.
        yield* drain
        expect(packages.updated.toSorted()).toEqual(follows.toSorted())
        // The next interval's scheduled check installs again.
        yield* TestClock.adjust(PluginUpdate.interval)
        yield* advance(() => packages.updated.length >= follows.length * 2)
        yield* drain
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
        Effect.ensuring(
          Effect.sync(() => {
            source.operations = []
            packages.available = false
            packages.stays = []
          }),
        ),
      )
      expect(packages.updated.toSorted()).toEqual([...follows, ...follows].toSorted())
    }),
  )

  it.effect("checks and updates once per interval, 24 hours after a slow startup", () =>
    Effect.gen(function* () {
      source.operations = [{ type: "add", target: "latest-plugin@latest", options: {} }]
      packages.available = true
      // Checks take a while, so the first ones finish well after startup.
      packages.delay = Duration.seconds(10)
      packages.checks = 0
      packages.updated = []
      source.activations = 0
      const sdk = yield* SdkPlugins.Service
      const directory = yield* tmpdirScoped()
      const locations = yield* LocationServiceMap.Service
      const started = yield* Clock.currentTimeMillis
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* advance(() => packages.updated.length === 1)
        // The update reloads and checks again; the newer version is still reported but isn't installed twice.
        yield* drain
        yield* plugins.awaitActivation
        expect(packages.updated).toEqual(["latest-plugin@latest"])
        // Other reloads in the same interval reuse the checks.
        const checks = packages.checks
        const activations = source.activations
        yield* sdk.register(greeter("interval-greet", "interval"))
        yield* advance(() => source.activations > activations)
        yield* drain
        yield* plugins.awaitActivation
        expect(packages.checks).toBe(checks)
        expect(packages.updated).toHaveLength(1)
        // The scheduled check exactly one interval after startup checks and installs again.
        yield* TestClock.adjust(started + PluginUpdate.interval - (yield* Clock.currentTimeMillis))
        yield* advance(() => packages.updated.length === 2)
        yield* drain
        expect(packages.checks).toBeGreaterThan(checks)
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
        Effect.ensuring(
          Effect.sync(() => {
            source.operations = []
            packages.available = false
            packages.delay = Duration.zero
          }),
        ),
      )
      expect(packages.updated).toEqual(["latest-plugin@latest", "latest-plugin@latest"])
    }),
  )

  for (const held of [true, false])
    it.live(`a local plugin that changes while a package installs ${held ? "stays as it was" : "loads"}`, () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        const file = path.join(directory.path, "local.ts")
        const code = (version: string) => `import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(directory.path)} + "/ran-${version}", "")
export default { id: "local-${version}", setup() {} }
`
        yield* Effect.promise(() => Bun.write(file, code("first")))
        let installed = false
        packages.installing = Effect.promise(async () => {
          await Bun.write(file, code("second"))
          source.held = held
          installed = true
        })
        // The package comes first, so the local plugin would load after the installation.
        source.operations = [
          { type: "add", target: "missing-plugin", options: {} },
          { type: "add", target: file, options: {} },
        ]
        const locations = yield* LocationServiceMap.Service
        const ids = yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          return (yield* plugins.list()).flatMap((plugin) => (plugin.state.status === "active" ? [plugin.id] : []))
        }).pipe(
          Effect.scoped,
          Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
          Effect.ensuring(
            Effect.sync(() => {
              source.operations = []
              source.held = false
              packages.installing = Effect.void
            }),
          ),
        )
        expect(installed).toBe(true)
        expect(existsSync(path.join(directory.path, "ran-first"))).toBe(true)
        expect(existsSync(path.join(directory.path, "ran-second"))).toBe(!held)
        expect(ids).toContain(Plugin.ID.make(held ? "local-first" : "local-second"))
      }),
    )

  it.effect("reloads for a trigger published while the initial generation is activating", () =>
    Effect.gen(function* () {
      source.activations = 0
      const sdk = yield* SdkPlugins.Service
      const entered = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      yield* sdk.register(
        define({
          id: "gated",
          effect: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(gate))),
        }),
      )
      let late = false
      const directory = yield* tmpdirScoped()
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const commands = yield* Command.Service
        yield* Deferred.await(entered)
        // Generation 0 is mid-setup: the reload feed must already be subscribed for this update to count.
        yield* sdk.register(
          define({
            id: "late",
            effect: (ctx) =>
              ctx.command
                .transform((editor) => editor.add({ name: "late-greet", execute: () => Effect.void }))
                .pipe(Effect.tap(() => Effect.sync(() => (late = true)))),
          }),
        )
        yield* Deferred.succeed(gate, undefined)
        yield* advance(() => late)
        yield* plugins.awaitActivation
        expect(yield* commands.get("late-greet")).toBeDefined()
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
      )
      expect(source.activations).toBe(2)
    }),
  )

  for (const targets of [["vaxon.config.policy", "vaxon.provider.opencode", "vaxon.config.agent"], ["*"]]) {
    it.effect(`keeps policy enforcement and the Console connection through plugin removals: ${targets}`, () =>
      Effect.gen(function* () {
        source.operations = targets.map((target) => ({ type: "remove", target }))
        const directory = yield* tmpdirScoped()
        const locations = yield* LocationServiceMap.Service
        const inventory = yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          return yield* plugins.list()
        }).pipe(
          Effect.scoped,
          Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
        )
        const status = (id: string) => inventory.find((plugin) => plugin.id === id)?.state.status
        expect(status("vaxon.config.policy")).toBe("active")
        expect(status("vaxon.provider.opencode")).toBe("active")
        // Removals still apply to everything else, including instance and builtin plugins.
        expect(status("vaxon.config.agent")).toBeUndefined()
        expect(inventory.some((plugin) => plugin.id === id)).toBe(targets[0] !== "*")
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            source.operations = []
          }),
        ),
      ),
    )
  }

  it.effect("coalesces a burst of reload triggers after the initial generation into one activation", () =>
    Effect.gen(function* () {
      source.activations = 0
      const sdk = yield* SdkPlugins.Service
      const directory = yield* tmpdirScoped()
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const commands = yield* Command.Service
        yield* plugins.awaitActivation
        expect(source.activations).toBe(1)

        yield* sdk.register(greeter("greet-a", "a"))
        yield* sdk.register(greeter("greet-b", "b"))
        yield* sdk.register(greeter("greet-c", "c"))
        yield* advance(() => source.activations > 1)
        yield* plugins.awaitActivation
        expect(yield* commands.get("greet-a")).toBeDefined()
        expect(yield* commands.get("greet-c")).toBeDefined()
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
      )
      expect(source.activations).toBe(2)
    }),
  )

  it.effect("reloads all booted locations when sdk.register is called inside a location context", () =>
    Effect.gen(function* () {
      source.activations = 0
      const sdk = yield* SdkPlugins.Service
      const dirA = yield* tmpdirScoped()
      const dirB = yield* tmpdirScoped()
      const refA = Location.Ref.make({ directory: AbsolutePath.make(dirA.path) })
      const refB = Location.Ref.make({ directory: AbsolutePath.make(dirB.path) })
      const locations = yield* LocationServiceMap.Service

      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
      }).pipe(Effect.provide(locations.get(refA)))

      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
      }).pipe(Effect.provide(locations.get(refB)))

      expect(source.activations).toBe(2)

      yield* sdk.register(greeter("greet-cross-location", "cross-location")).pipe(Effect.provide(locations.get(refA)))

      yield* advance(() => source.activations === 4)

      for (const ref of [refA, refB]) {
        const command = yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          const commands = yield* Command.Service
          yield* plugins.awaitActivation
          return yield* commands.get("greet-cross-location")
        }).pipe(Effect.provide(locations.get(ref)))
        expect(command).toBeDefined()
      }
    }),
  )

  it.effect("runs SDK plugin aisdk.sdk hooks before the dynamic npm fallback", () =>
    Effect.gen(function* () {
      const sdk = yield* SdkPlugins.Service
      const providerID = Provider.ID.make("cloudflare")
      const fakeLanguageModel: LanguageModelV3 = {
        specificationVersion: "v3",
        provider: "cloudflare",
        modelId: "workers-ai",
        supportedUrls: {},
        doGenerate: () => Promise.reject(new Error("unused")),
        doStream: () => Promise.reject(new Error("unused")),
      }
      yield* sdk.register(
        define({
          id: "cloudflare.aisdk",
          effect: (ctx) =>
            ctx.aisdk
              .hook(
                "sdk",
                (evt) => {
                  if (evt.package !== "agents/models/vaxon") return Effect.void
                  evt.sdk = { languageModel: () => fakeLanguageModel }
                  return Effect.void
                },
                { providerID },
              )
              .pipe(Effect.asVoid),
        }),
      )
      const directory = yield* tmpdirScoped()
      const locations = yield* LocationServiceMap.Service
      const language = yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const aisdk = yield* AISDK.Service
        yield* plugins.awaitActivation
        return yield* aisdk.language(
          Model.Info.make({
            ...Model.Info.default(providerID, Model.ID.make("workers-ai")),
            modelID: Model.ID.make("workers-ai"),
            package: "aisdk:agents/models/vaxon",
          }),
        )
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
      )
      expect(language).toBe(fakeLanguageModel)
    }),
  )

  it.live("runs plugin skill transforms after disk and MCP skills and before policy", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const vaxon = path.join(directory.path, ".vaxon")
      const agents = path.join(directory.path, ".agents")
      const pluginFile = path.join(directory.path, "skill-scope.ts")
      const markdown = (name: string, description: string) =>
        `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`
      yield* Effect.promise(() =>
        Promise.all([
          Bun.write(path.join(vaxon, "skills/disk-skill/SKILL.md"), markdown("disk-skill", "From .vaxon")),
          Bun.write(path.join(vaxon, "skills/browser/SKILL.md"), markdown("browser", "Custom browser")),
          Bun.write(path.join(agents, "skills/compat-skill/SKILL.md"), markdown("compat-skill", "From .agents")),
          Bun.write(
            pluginFile,
            `export default {
              id: "skill-scope",
              async setup(ctx) {
                await ctx.skill.transform((editor) => {
                  editor.update("disk-skill", (skill) => {
                    skill.autoinvoke = false
                  })
                  editor.update("compat-skill", (skill) => {
                    skill.autoinvoke = false
                  })
                  editor.add({
                    id: "denied-skill",
                    name: "Denied",
                    description: "Blocked by policy",
                    path: "skill://denied-skill/SKILL.md",
                    content: "denied",
                  })
                })
              },
            }`,
          ),
        ]),
      )
      config.layer = Config.testLayer(
        [
          new Directory({ type: "directory", path: AbsolutePath.make(vaxon) }),
          new Document({
            type: "document",
            info: Schema.decodeUnknownSync(Info)({
              policies: [{ action: "skill.use", resource: "denied-skill", effect: "deny" }],
            }),
          }),
        ],
        { claude: [], agents: [AbsolutePath.make(agents)] },
      )
      source.operations = [{ type: "add", target: pluginFile, options: {} }]
      const locations = yield* LocationServiceMap.Service
      const result = yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const skills = yield* Skill.Service
        yield* plugins.awaitActivation
        const initial = {
          disk: yield* skills.get(Skill.ID.make("disk-skill")),
          compat: yield* skills.get(Skill.ID.make("compat-skill")),
          browser: yield* skills.get(Skill.ID.make("browser")),
          denied: yield* skills.get(Skill.ID.make("denied-skill")),
        }
        yield* skills.reload()
        return {
          initial,
          reloadedDisk: yield* skills.get(Skill.ID.make("disk-skill")),
          reloadedCompat: yield* skills.get(Skill.ID.make("compat-skill")),
          order: (yield* plugins.list()).map((plugin) => plugin.id),
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
        Effect.ensuring(
          Effect.sync(() => {
            source.operations = []
            config.layer = undefined
          }),
        ),
      )

      expect(result.initial.disk?.autoinvoke).toBe(false)
      expect(result.initial.compat?.autoinvoke).toBe(false)
      expect(result.reloadedDisk?.autoinvoke).toBe(false)
      expect(result.reloadedCompat?.autoinvoke).toBe(false)
      expect(result.initial.browser?.description).toBe("Custom browser")
      expect(result.initial.denied).toBeUndefined()

      const index = (name: string) => result.order.indexOf(Plugin.ID.make(name))
      expect(index("vaxon.skill")).toBeGreaterThanOrEqual(0)
      expect(index("vaxon.skill")).toBeLessThan(index("vaxon.config.compatibility"))
      expect(index("vaxon.config.compatibility")).toBeLessThan(index("vaxon.config.skill"))
      expect(index("vaxon.config.skill")).toBeLessThan(index("vaxon.mcp.skill"))
      expect(index("vaxon.mcp.skill")).toBeLessThan(index(id))
      expect(index(id)).toBeLessThan(index("skill-scope"))
      expect(index("skill-scope")).toBeLessThan(index("vaxon.config.policy"))
      expect(index("vaxon.config.agent")).toBeGreaterThanOrEqual(0)
      expect(index("vaxon.config.agent")).toBeLessThan(index("vaxon.browser"))
    }),
  )
})
