export * as Config from "./config.js"

import { makeLocationNode } from "@vaxon/util/effect/app-node"
import path from "path"
import { isDeepStrictEqual } from "node:util"
import { isRecord } from "@vaxon/util/record"
import { applyEdits, modify, type ParseError, parse } from "jsonc-parser"
import { Context, Effect, FiberHandle, FiberMap, Layer, Option, PubSub, Ref, Schema, Semaphore, Stream } from "effect"
import { Directory, Document, Info, type Patch, type Entry, Event } from "@vaxon/schema/config"
import { App } from "./app.js"
import { Credential } from "./credential.js"
import { FlagResolve } from "./flag/resolve.js"
import { Bus } from "./bus.js"
import { Watcher } from "./filesystem/watcher.js"
import { FSUtil } from "@vaxon/util/fs-util"
import { Global } from "@vaxon/util/global"
import { EnvironmentHost } from "./environment/host.js"
import { Location } from "./location.js"
import { AbsolutePath } from "./schema.js"
import { ConfigVariable } from "./config/variable.js"
import { ConfigNormalize } from "./config/normalize.js"
import { ConfigDiscovery } from "./config/discovery.js"
import { ConfigTrust } from "./config/trust.js"
import { ConfigWatch } from "./config/watch.js"
import { ConfigIntegration } from "./config/integration.js"
import { ManagedPolicy } from "./managed-policy.js"
import { Connection } from "@vaxon/schema/connection"
import { WellKnown } from "./wellknown.js"
import { AppProcess } from "@vaxon/util/process"
import { ChildProcess } from "effect/process"
import { ConfigHost } from "#config-host"
import { LeanSettings } from "@vaxon/lean/settings"
import { LeanTrust } from "@vaxon/lean/trust/index"

const decodeOptions = { errors: "all", onExcessProperty: "ignore" } as const
const decodeInfo = Schema.decodeUnknownOption(Info, decodeOptions)

export function latest<K extends keyof Info>(entries: readonly Entry[], key: K): Info[K] | undefined {
  return entries.findLast((entry): entry is Document => entry.type === "document" && entry.info[key] !== undefined)
    ?.info[key]
}

/** Parses an inline JSON/JSONC config string into a Document without filesystem or Location services. */
export function parseInline(text: string): Option.Option<Document> {
  const errors: ParseError[] = []
  const input: unknown = parse(ConfigVariable.substituteEnv(text), errors, { allowTrailingComma: true })
  if (errors.length) return Option.none()
  const result = ConfigNormalize.normalize(input)
  if (result.type === "rejected") return Option.none()
  return Option.map(decodeInfo(result.encoded), (info) => new Document({ type: "document", info }))
}

export type IntegrationResult = ConfigIntegration.IntegrationResult

export interface Interface {
  /** Returns location config documents and discovery sources from lowest to highest priority. */
  readonly entries: () => Effect.Effect<Entry[]>
  /** Compatibility roots consumed by internal compatibility plugins. */
  readonly compatibility?: () => Effect.Effect<{
    readonly claude: readonly AbsolutePath[]
    readonly agents: readonly AbsolutePath[]
  }>
  /**
   * Streams raw filesystem updates under config roots. Config owns root
   * topology and watch reconciliation; domain owners filter this feed for the
   * source files they parse and rebuild their own state.
   */
  readonly changes: () => Stream.Stream<Watcher.Update>
  /** Updates supported global config fields while preserving unrelated JSONC content. */
  readonly update?: (patch: Patch) => Effect.Effect<void, FSUtil.Error>
  /**
   * Replaces, or clears with `undefined`, the document an integration connection contributes. It loads right after
   * managed policies: its settings layer below remote, user, and project config, while its policies outrank theirs.
   * Changing it reloads config like any other source.
   */
  readonly integration?: (
    integrationID: ConfigIntegration.Document["integrationID"],
    document: ConfigIntegration.Document | undefined,
  ) => Effect.Effect<IntegrationResult>
  // [lean] a setting that was just written counts at once, without waiting for the file watcher
  readonly reload?: () => Effect.Effect<void>
  // [lean] the entries with an empty document for each source that is there but unusable, and the paths or names of those
  readonly files?: () => Effect.Effect<{
    readonly entries: readonly Entry[]
    readonly broken: ReadonlySet<string>
    /** What a source without a file is called; it comes from the user or an organization. */
    readonly names?: Pick<ReadonlyMap<Entry, string>, "get">
  }>
  // [lean] a project's settings wait for a yes; missing where nothing asks
  readonly trust?: {
    readonly question: Effect.Effect<LeanTrust.Question | undefined>
    readonly allow: (hash: string) => Effect.Effect<boolean>
    /** Runs a write of the tool's own dialogs to a settings file; an earlier yes then covers the new text. */
    readonly keep: <E, R>(file: string, text: string, write: Effect.Effect<void, E, R>) => Effect.Effect<void, E, R>
    /**
     * For whoever reads files below the settings folders, right before it does. `held`: approved settings are in force
     * and their files have changed since, so keep what is loaded; the entries are those without the project.
     */
    readonly view: Effect.Effect<{ readonly held: boolean; readonly entries: Entry[] }>
  }
}

// [lean] see Interface.trust
export const view = (config: Interface) =>
  config.trust?.view ?? Effect.map(config.entries(), (entries) => ({ held: false, entries }))

// [lean] what one load read, and which sources were there but could not be used
type References = Set<string> & { readonly broken: Set<string>; readonly texts?: Map<string, string> }

export const Options = Schema.Struct({
  project: Schema.optional(Schema.Boolean),
  // false skips the system and global config dirs, ~/.claude, and ~/.agents;
  // wellknown, file, and content entries still load.
  global: Schema.optional(Schema.Boolean),
  system: Schema.optional(Schema.Union([Schema.Boolean, Schema.String])),
  // false skips ~/.claude and project .claude dirs.
  claude: Schema.optional(Schema.Boolean),
  file: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  debounce: Schema.optional(Schema.DurationFromString),
})
export type Options = typeof Options.Type

export class Service extends Context.Service<Service, Interface>()("@vaxon/Config") {}

export interface TestInterface extends Interface {
  /** Replaces the entries returned by subsequent entries() calls. */
  readonly setEntries: (entries: Entry[]) => Effect.Effect<void>
  /** Emits one filesystem update to every changes() subscriber. */
  readonly emitChange: (update: Watcher.Update) => Effect.Effect<void>
}

export class Test extends Context.Service<Test, TestInterface>()("@vaxon/Config/Test") {}

/** In-memory config for tests: static entries with replaceable state and a test-driven change feed. */
export const testLayer = (
  initial: Entry[] = [],
  compatibility: { readonly claude: readonly AbsolutePath[]; readonly agents: readonly AbsolutePath[] } = {
    claude: [],
    agents: [],
  },
) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const entries = yield* Ref.make(initial)
      const integrations = yield* Ref.make(new Map<string, ConfigIntegration.Document>())
      const updates = yield* PubSub.unbounded<Watcher.Update>()
      const service = Test.of({
        entries: () =>
          Effect.all([Ref.get(integrations), Ref.get(entries)]).pipe(
            Effect.map(([documents, entries]) => [...documents.values(), ...entries]),
          ),
        compatibility: () => Effect.succeed(compatibility),
        changes: () => Stream.fromPubSub(updates),
        setEntries: (next) => Ref.set(entries, next),
        emitChange: (update) => PubSub.publish(updates, update).pipe(Effect.asVoid),
        integration: (integrationID, document) =>
          Ref.update(integrations, (current) => {
            // Like config, keeps the document it holds when handed a deep-equal one.
            if (isDeepStrictEqual(current.get(integrationID), document)) return current
            const next = new Map(current)
            next.delete(integrationID)
            return document ? next.set(integrationID, document) : next
          }).pipe(
            Effect.andThen(Ref.get(integrations)),
            Effect.map((documents): IntegrationResult => {
              const document = documents.get(integrationID)
              return document ? { _tag: "Applied", document } : { _tag: "Cleared" }
            }),
          ),
      })
      return Context.empty().pipe(Context.add(Service, service), Context.add(Test, service))
    }),
  )

export const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const host = yield* EnvironmentHost.Service
      const location = yield* Location.Service
      const watcher = yield* Watcher.Service
      const bus = yield* Bus.Service
      const credentials = yield* Credential.Service
      const globalService = yield* Global.Service
      const wellknown = yield* WellKnown.Service
      const processes = yield* AppProcess.Service
      const app = yield* App.Service
      const overrides = yield* FlagResolve.Overrides
      const gate = yield* LeanTrust.Current // [lean]
      const trust = gate && options?.project !== false ? yield* ConfigTrust.make() : undefined // [lean]
      const integrations = new Map<string, ConfigIntegration.Document>()
      // Integrations set their documents from outside this layer, so their reloads run with its services.
      const context = yield* Effect.context<FSUtil.Service | Global.Service | Location.Service>()
      const reloadLock = Semaphore.makeUnsafe(1)
      const updateLock = LeanSettings.writing(globalService.config) // [lean] shared with the settings of the features
      const parseInfo = Effect.fn("Config.parseInfo")(function* (text: string, source: string) {
        const errors: ParseError[] = []
        const input: unknown = parse(text, errors, { allowTrailingComma: true })
        if (errors.length) {
          yield* Effect.logWarning("configuration normalization diagnostic", {
            source,
            path: "$",
            kind: "invalid",
            action: "rejected malformed JSON or JSONC document",
          })
          return
        }
        const result = ConfigNormalize.normalize(input)
        // Every reload repeats routine notes. Rejected configs and dropped malformed or removed settings need a warning.
        yield* Effect.forEach(result.diagnostics, (diagnostic) => {
          const warn = result.type === "rejected" || diagnostic.kind === "invalid" || diagnostic.kind === "removed"
          const log = warn ? Effect.logWarning : Effect.logDebug
          return log("configuration normalization diagnostic", {
            source,
            path: diagnostic.path[0] === "$" ? "$" : `$.${diagnostic.path.join(".")}`,
            kind: diagnostic.kind,
            action: diagnostic.message,
          })
        })
        if (result.type === "rejected") return
        const info = Option.getOrUndefined(decodeInfo(result.encoded))
        if (info) return info
        yield* Effect.logWarning("configuration normalization diagnostic", {
          source,
          path: "$",
          kind: "invalid",
          action: "rejected canonical configuration after final validation",
        })
      })

      const loadDocument = Effect.fnUntraced(function* (
        substitute: Parameters<typeof ConfigVariable.substitute>[0],
        path?: AbsolutePath,
      ) {
        const text = yield* ConfigVariable.substitute(substitute)
        const source = substitute.type === "path" ? substitute.path : substitute.source
        const info = yield* parseInfo(text, source)
        if (!info) return
        return new Document({ type: "document", ...(path ? { path } : {}), info })
      })

      // [lean] names of the sources without a file
      const names = new WeakMap<Entry, string>()
      const named = <Item extends Entry>(entry: Item, name: string | undefined) => {
        if (name !== undefined) names.set(entry, name)
        return entry
      }
      const unusableSource = (name: string, references: References, path?: AbsolutePath) => {
        references.broken.add(name)
        return named(new Document({ type: "document", ...(path ? { path } : {}), info: new Info({}) }), name)
      }
      // [lean] an unusable source must not look like a missing one; an empty one sets nothing, as in stock
      const loadVirtual = Effect.fnUntraced(function* (
        input: Extract<Parameters<typeof ConfigVariable.substitute>[0], { type: "virtual" }> & {
          readonly references: References
        },
        options: { readonly path?: AbsolutePath; readonly name?: string } = {},
      ) {
        const name = options.name ?? input.source
        const document = yield* loadDocument(input, options.path)
        if (document) return named(document, name)
        return input.text.trim() ? unusableSource(name, input.references, options.path) : undefined
      })

      const loadFile = Effect.fnUntraced(function* (filepath: string, references: References, checked = false) {
        const text = yield* fs.readFileStringSafe(filepath)
        // [lean] an unusable file must not look like a missing one; an empty file sets nothing, as in stock
        const unusable = () => {
          references.broken.add(filepath)
          return new Document({ type: "document", path: AbsolutePath.make(filepath), info: new Info({}) })
        }
        if (text === undefined)
          return Option.isSome(yield* fs.stat(filepath).pipe(Effect.option)) ? unusable() : undefined
        references.add(filepath)
        references.texts?.set(filepath, text) // [lean] exactly this text gets the yes
        const document = yield* loadDocument(
          // [lean] a project's file is read before the question, so it reaches no network path
          { type: "path", path: filepath, text, references, refuse: checked ? trust?.refuses : undefined },
          AbsolutePath.make(filepath),
        )
        return document ?? (text.trim() ? unusable() : undefined)
      })

      const loadWellknownEntry = Effect.fnUntraced(function* (entry: WellKnown.Entry, references: References) {
        const auth = entry.manifest.auth
        const credential = (yield* credentials.list(entry.integrationID)).at(-1)
        const variables = auth && credential?.value.type === "key" ? { [auth.env]: credential.value.key } : undefined
        // Logging out drops the saved remote config, so the source supplies nothing until a fresh fetch succeeds.
        if (!variables) return yield* wellknown.clearCached(entry.origin).pipe(Effect.as([]))
        // A failed refresh keeps the last resolved config so remote providers and allowlists do not disappear.
        const configs = yield* wellknown
          .resolve(entry, variables)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to load wellknown config", { source: entry.origin, error }).pipe(
                Effect.andThen(wellknown.cached(entry.origin)),
              ),
            ),
          )
        return yield* Effect.forEach(configs, (config, index) =>
          loadVirtual(
            {
              type: "virtual",
              source: entry.origin,
              dir: entry.origin,
              text: JSON.stringify(config),
              env: variables,
              references,
            },
            { name: index ? `${entry.origin} (${index + 1})` : entry.origin }, // [lean] one name for each document
          ).pipe(
            Effect.map((document) =>
              document
                ? named(
                    new ConfigIntegration.WellKnownDocument({
                      type: "document",
                      info: document.info,
                      integrationID: entry.integrationID,
                    }),
                    names.get(document),
                  )
                : undefined,
            ),
          ),
        ).pipe(Effect.map((documents) => documents.filter((document) => document !== undefined)))
      })

      const loadWellknown = Effect.fn("Config.loadWellknown")(function* (references: References) {
        const entries = yield* wellknown
          .entries()
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to discover wellknown config", { error }).pipe(Effect.as([] as const)),
            ),
          )
        return yield* Effect.forEach(entries, (entry) =>
          loadWellknownEntry(entry, references).pipe(
            Effect.map((documents) => ({ integrationID: entry.integrationID, documents })),
          ),
        )
      })

      // `integration.use` decides whether an integration may supply anything. Only managed policies can withhold the
      // documents an integration delivers, so a project file can never strip the Console document carrying org policy.
      // A withheld document keeps its policies, so denying an integration never lifts the restrictions it carries.
      const supplies = Effect.fnUntraced(function* (
        lockdown: ReturnType<typeof ManagedPolicy.statements>,
        integrationID: string,
        connection?: Connection.Info,
      ) {
        const stored =
          connection?.type === "credential" ? yield* credentials.get(Credential.ID.make(connection.id)) : undefined
        const resource = ManagedPolicy.integrationResource(
          integrationID,
          stored ? ManagedPolicy.account(stored.value) : undefined,
        )
        return ManagedPolicy.decision(lockdown, "integration.use", resource) !== "deny"
      })

      const loadPreferences = Effect.fn("Config.loadPreferences")(function* (
        plist: AbsolutePath,
        references: References,
      ) {
        const result = yield* processes
          .run(ChildProcess.make("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist], { stdin: "ignore" }), {
            timeout: "10 seconds",
          })
          .pipe(Effect.flatMap(AppProcess.requireSuccess), Effect.option)
        if (Option.isNone(result)) {
          yield* Effect.logWarning("failed to convert managed preferences", { source: plist })
          return [unusableSource(plist, references, plist)] // [lean]
        }
        references.add(plist)
        const document = yield* loadVirtual(
          {
            type: "virtual",
            source: plist,
            dir: path.dirname(plist),
            text: ConfigDiscovery.stripPreferenceMetadata(result.value.stdout.toString()),
            references,
          },
          { path: plist },
        )
        return document ? [document] : []
      })

      const loadRegistry = Effect.fn("Config.loadRegistry")(function* (references: References) {
        const value = yield* Effect.tryPromise({ try: () => ConfigHost.registryConfig(), catch: String }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to read managed registry config", {
              source: ConfigDiscovery.registryKey,
              error,
            }).pipe(Effect.as(null)),
          ),
        )
        if (value === null) return [unusableSource(ConfigDiscovery.registryKey, references)] // [lean]
        if (value === undefined) return []
        const document = yield* loadVirtual({
          type: "virtual",
          source: ConfigDiscovery.registryKey,
          dir: ConfigDiscovery.systemDirectory(),
          text: value,
          references,
        })
        return document ? [document] : []
      })

      const loadDirectory = Effect.fnUntraced(function* (
        directory: AbsolutePath,
        references: References,
        checked = false,
      ) {
        return [
          ...(yield* Effect.forEach(ConfigDiscovery.names, (file) =>
            loadFile(path.join(directory, file), references, checked),
          ).pipe(Effect.map((configs) => configs.filter((config): config is Document => config !== undefined)))),
          new Directory({ type: "directory", path: directory }),
        ]
      })

      // [lean] what is in force of a project's settings, and the question when the files say something else
      interface Guard {
        readonly enabled: boolean
        /** The state that a yes was given to; undefined while nothing was checked. */
        readonly hash?: string
        readonly project: ConfigTrust.Project
        readonly direct: readonly Document[]
        readonly folders: readonly Entry[]
        readonly broken: ReadonlySet<string>
        /** The files on disk wait for an answer; without a question there are too many of them to check. */
        readonly waiting?: { readonly question?: LeanTrust.Question }
      }
      let guard: Guard | undefined
      const admit = Effect.fn("Config.admit")(function* (
        trust: ConfigTrust.Trust,
        enabled: boolean,
        next: Pick<Guard, "project" | "direct" | "folders" | "broken">,
      ): Effect.fn.Return<Guard> {
        if (!enabled) return { ...next, enabled }
        const snapshot = yield* trust.snapshot(next.project)
        if (snapshot && (snapshot.digests.size === 0 || (yield* trust.approved(snapshot.hash))))
          return { ...next, enabled, hash: snapshot.hash }
        const none = { ...next, direct: [], folders: [], broken: new Set<string>() }
        // [lean] settings whose files are gone go at once, also while programs of the repository wait.
        const kept = (snapshot?.programs ? undefined : guard) ?? none
        const changed = kept.direct.length + kept.folders.length > 0
        return {
          ...kept,
          enabled,
          waiting: snapshot ? { question: trust.question(next.project, snapshot, changed) } : {},
        }
      })

      const load = Effect.fn("Config.load")(function* (sources: ConfigDiscovery.Sources) {
        const references: References = Object.assign(new Set<string>(), { broken: new Set<string>() })
        // [lean] the files of the project are read on their own, and count only once they are admitted below
        const roots = sources.project.flatMap((root) => (root.present ? [root.path] : []))
        const foreign = new Set<string>(
          trust
            ? yield* Effect.filter([...sources.direct, ...roots], (item) => Effect.map(trust.own(item), (own) => !own))
            : [],
        )
        const local = Object.assign(new Set<string>(), { broken: new Set<string>(), texts: new Map<string, string>() })
        const into = (item: string): References => (foreign.has(item) ? local : references)
        const theirs = (entry: Entry) =>
          entry.path !== undefined && (foreign.has(entry.path) || foreign.has(path.dirname(entry.path)))
        const explicit = sources.explicit
          ? yield* loadFile(sources.explicit, references).pipe(
              Effect.map((config) => (config ? [config] : [])),
              Effect.orDie,
            )
          : []
        const content =
          options?.content !== undefined
            ? yield* loadVirtual({
                type: "virtual",
                source: "VAXON_CONFIG_CONTENT",
                dir: location.directory,
                text: options.content,
                references,
              }).pipe(
                Effect.map((document) => (document ? [document] : [])),
                Effect.orDie,
              )
            : []

        // Managed settings load last so they override everything, and MDM
        // preferences and Group Policy outrank the system directory as in V1.
        // Policies evaluate in reverse load order, so managed policies split
        // off and load first to keep final file-based authority.
        const managed = [
          ...(sources.system?.present ? yield* loadDirectory(sources.system.path, references).pipe(Effect.orDie) : []),
          ...(sources.preferences ? yield* loadPreferences(sources.preferences, references).pipe(Effect.orDie) : []),
          ...(sources.registry ? yield* loadRegistry(references).pipe(Effect.orDie) : []),
        ]
        const managedPolicies = managed
          .flatMap((entry) =>
            entry.type === "document" && entry.info.policies
              ? [
                  new Document({
                    type: "document",
                    path: entry.path,
                    info: new Info({ policies: entry.info.policies }),
                  }),
                ]
              : [],
          )
          .toReversed()
        const managedSettings = managed.map((entry) =>
          entry.type === "document"
            ? named(
                new Document({ ...entry, info: new Info({ ...entry.info, policies: undefined }) }),
                names.get(entry), // [lean]
              )
            : entry,
        )
        // Integration documents load right after managed policies: every remote, user, and project layer overrides
        // their settings, and since policies evaluate earliest-loaded first, only managed policies outrank theirs.
        // Global entries sit below explicit and direct files; project directories rank above them.
        const globalSupplementary = sources.global
          ? yield* loadDirectory(sources.global, references).pipe(Effect.orDie)
          : []
        // [lean] the user's own files say whether those of the project are checked, so they are read first
        const enabled = LeanTrust.enabled(
          [...globalSupplementary, ...explicit, ...content, ...managedSettings].flatMap((entry) =>
            entry.type === "document" ? [entry.info.lean] : [],
          ),
        )
        const checked = (item: string) => enabled && foreign.has(item)
        const allDirect = yield* Effect.forEach(sources.direct, (filepath) =>
          loadFile(filepath, into(filepath), checked(filepath)),
        ).pipe(
          Effect.orDie,
          Effect.map((entries) => entries.filter((entry): entry is Document => entry !== undefined)),
        )
        const allSupplementary = yield* Effect.forEach(
          sources.project.filter((root) => root.present),
          (root) => loadDirectory(root.path, into(root.path), checked(root.path)),
        ).pipe(
          Effect.orDie,
          Effect.map((entries) => entries.flat()),
        )
        // [lean] without a yes only the user's own files count, and what is in force already
        const admitted = trust
          ? yield* admit(trust, enabled, {
              project: {
                files: sources.direct.filter(
                  (item) => foreign.has(item) && (local.texts.has(item) || local.broken.has(item)),
                ),
                roots: roots.filter((item) => foreign.has(item)),
                documents: [...allDirect, ...allSupplementary].filter(
                  (entry): entry is Document => entry.type === "document" && theirs(entry),
                ),
                references: new Set([...local].filter((item) => !local.texts.has(item))),
                texts: local.texts,
              },
              direct: allDirect.filter(theirs),
              folders: allSupplementary.filter(theirs),
              broken: local.broken,
            })
          : undefined
        const waiting = admitted?.waiting !== undefined
        const direct = waiting ? [...allDirect.filter((entry) => !theirs(entry)), ...admitted.direct] : allDirect
        const projectSupplementary = waiting
          ? [...allSupplementary.filter((entry) => !theirs(entry)), ...admitted.folders]
          : allSupplementary
        for (const item of local) references.add(item)
        for (const item of admitted?.broken ?? []) references.broken.add(item)
        const lockdown = ManagedPolicy.statements(managedPolicies)
        const integrated = yield* Effect.forEach(integrations.values(), (document) =>
          supplies(lockdown, document.integrationID, document.connection).pipe(
            Effect.map((allowed) => ConfigIntegration.result(document, allowed)),
          ),
        )
        const wellknownDocuments = yield* Effect.forEach(yield* loadWellknown(references).pipe(Effect.orDie), (entry) =>
          supplies(lockdown, entry.integrationID).pipe(
            Effect.map((allowed) =>
              allowed
                ? entry.documents
                : entry.documents
                    .filter((document) => !references.broken.has(names.get(document) ?? "")) // [lean] it has no policies
                    .map(
                      (document) =>
                        new ConfigIntegration.WellKnownDocument({
                          ...document,
                          info: new Info({ policies: document.info.policies }),
                        }),
                    ),
            ),
          ),
        )
        const below = [
          // [lean] first, so that no other policy can give the edit tools the file with the answers
          ...(trust && admitted?.enabled
            ? [new Document({ type: "document", info: new Info({ policies: trust.policies }) })]
            : []),
          ...managedPolicies,
          ...integrated.map((result) => result.document),
          ...wellknownDocuments.flat(),
          ...globalSupplementary,
          ...explicit,
          ...direct,
          ...projectSupplementary,
        ]
        const above = [...content, ...managedSettings]
        // Config can't read the Flag service, which reads Config, so it resolves project_overlay from everything but
        // the overlay itself.
        const overlay = FlagResolve.resolve({ entries: [...below, ...above], channel: app.channel, overrides })
          .project_overlay.enabled
          ? yield* ConfigDiscovery.overlay(options)
          : undefined
        const effective = overlay ? { ...sources, project: [...sources.project, overlay] } : sources
        const documents = [
          ...below,
          ...(overlay?.present ? yield* loadDirectory(overlay.path, references).pipe(Effect.orDie) : []),
          ...above,
        ]
        // Resolve after every document, overlay included, has added its references.
        const targets = yield* ConfigWatch.targets(references)
        return {
          integrationResults: new Map(integrated.map((result) => [result.document.integrationID, result])),
          configs: documents,
          broken: references.broken,
          guard: admitted, // [lean]
          sources: effective,
          targets,
          isInput: ConfigWatch.inputs(effective, references, targets),
        }
      })

      const initial = yield* ConfigDiscovery.discover(options)
      const first = yield* load(initial)
      let { configs, broken, isInput, sources, targets, integrationResults } = first
      // [lean] says once for each state of the files that they were not loaded
      const settle = Effect.fnUntraced(function* (next: Guard | undefined) {
        const before = guard
        guard = next
        if (!gate || !next?.waiting || isDeepStrictEqual(before?.waiting, next.waiting)) return
        const { question } = next.waiting
        yield* Effect.logInfo("project settings wait for an answer", {
          project: location.project.directory,
          files: question?.files.length ?? "too many to check",
        })
        const changed = next.direct.length + next.folders.length > 0
        gate.notice(LeanTrust.notice(question ?? { project: location.project.directory, changed }))
      })
      yield* settle(first.guard)
      // [lean] any file of a settings folder counts, not only those that hold settings
      const counts = (file: string) =>
        isInput(file) ||
        (guard?.enabled === true && sources.project.some((root) => root.present && FSUtil.contains(root.path, file)))
      const updates = yield* PubSub.unbounded<Watcher.Update>()
      const reloads = yield* PubSub.sliding<void>(1)
      // Readiness rescans recover writes made before a watch attached.
      const requestReload = PubSub.publish(reloads, undefined).pipe(Effect.asVoid)
      const watched = yield* FiberMap.make<string>()
      const reconcile = Effect.fn("Config.reconcileWatches")(function* (
        sources: ConfigDiscovery.Sources,
        targets: readonly string[],
      ) {
        // Config.node builds concurrently with FileSystem.node; skip watching ancestor/global roots when a local
        // location directory is missing so failed Location boots do not subscribe before FileSystem rejects them.
        if (location.workspaceID === undefined && host.available && !(yield* fs.isDir(location.directory))) {
          yield* FiberMap.clear(watched)
          return
        }
        const plan = ConfigWatch.plan(sources, targets)
        for (const key of Array.from(watched, ([key]) => key)) {
          if (!plan.has(key)) yield* FiberMap.remove(watched, key)
        }
        for (const [key, target] of plan) {
          let real = target.path
          const ready = Effect.gen(function* () {
            real = yield* fs.resolve(target.path)
            yield* requestReload
          })
          yield* watcher.subscribe(target, ready).pipe(
            Effect.flatMap(
              Stream.runForEach((update) =>
                Effect.gen(function* () {
                  yield* PubSub.publish(updates, update)
                  if (counts(update.path)) return yield* requestReload // [lean] stock: isInput
                  // Native watches can report the canonical path even after the root was deleted.
                  if (real === target.path || !FSUtil.contains(real, update.path)) return
                  if (counts(path.join(target.path, path.relative(real, update.path)))) yield* requestReload // [lean] the same
                }),
              ),
            ),
            FiberMap.run(watched, key, { onlyIfMissing: true, startImmediately: true }),
          )
        }
      })

      const reloadUnlocked = Effect.fn("Config.reload")(function* () {
        const next = yield* load(yield* ConfigDiscovery.discover(options))
        isInput = next.isInput
        targets = next.targets
        integrationResults = next.integrationResults
        yield* reconcile(next.sources, next.targets)
        const compatibilityChanged =
          !isDeepStrictEqual(sources.claude, next.sources.claude) ||
          !isDeepStrictEqual(sources.agents, next.sources.agents)
        const state = (item?: Guard) => [item?.enabled, item?.hash, item?.waiting]
        const same =
          isDeepStrictEqual(configs, next.configs) &&
          isDeepStrictEqual(broken, next.broken) &&
          isDeepStrictEqual(state(guard), state(next.guard)) // [lean]
        if (same && !compatibilityChanged) return
        sources = next.sources
        configs = next.configs
        broken = next.broken
        yield* settle(next.guard) // [lean]
        yield* bus.publish(Event.Updated, {})
      })

      const reload = () => reloadLock.withPermit(reloadUnlocked())

      // [lean] the files as they are at this moment, when they are still those that are in force
      const unchanged = Effect.fn("Config.unchanged")(function* (trust: ConfigTrust.Trust) {
        const current = guard
        if (!current || current.waiting) return
        const texts = new Map<string, string>()
        for (const file of current.project.texts.keys())
          texts.set(file, (yield* fs.readFileStringSafe(file).pipe(Effect.orElseSucceed(() => undefined))) ?? "")
        const snapshot = yield* trust.snapshot({ ...current.project, texts })
        return snapshot?.hash === current.hash ? snapshot : undefined
      })

      // Subscribe eagerly so synchronous watch readiness isn't dropped.
      const pendingReloads = yield* PubSub.subscribe(reloads)
      yield* Stream.fromSubscription(pendingReloads).pipe(
        Stream.debounce(options?.debounce ?? "100 millis"),
        Stream.runForEach(() =>
          reload().pipe(Effect.catchCause((cause) => Effect.logError("failed to reload config", { cause }))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* bus.subscribe(Credential.Event.Switched).pipe(
        Stream.filterEffect((event) =>
          wellknown.entries().pipe(
            Effect.map((entries) => entries.some((entry) => entry.integrationID === event.data.integrationID)),
            Effect.orElseSucceed(() => false),
          ),
        ),
        Stream.runForEach(() =>
          reload().pipe(Effect.catchCause((cause) => Effect.logError("failed to reload wellknown config", { cause }))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      const wellknownPolling = yield* FiberHandle.make<void, never>()
      const wellknownLoop = Effect.gen(function* () {
        while (wellknown.snapshot().length > 0) {
          yield* Effect.sleep("10 minutes")
          if (!wellknown.snapshot().length) return
          yield* Effect.gen(function* () {
            const changed = yield* wellknown
              .refresh()
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("failed to refresh wellknown manifests", { error }).pipe(Effect.as(false)),
                ),
              )
            if (!changed) yield* reload()
          }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to refresh wellknown config", { cause })))
        }
      })
      const syncWellknownPoll = Effect.suspend(() =>
        wellknown.snapshot().length > 0
          ? FiberHandle.run(wellknownPolling, wellknownLoop, { onlyIfMissing: true })
          : FiberHandle.clear(wellknownPolling),
      )
      yield* bus.subscribe(WellKnown.Event.Updated).pipe(
        Stream.runForEach(() =>
          reload().pipe(
            Effect.catchCause((cause) => Effect.logError("failed to reload wellknown sources", { cause })),
            Effect.andThen(syncWellknownPoll),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* syncWellknownPoll
      yield* reloadLock.withPermit(Effect.suspend(() => reconcile(sources, targets)))

      const update = Effect.fn("Config.update")(
        function* (patch: Patch) {
          const directory = initial.global ?? AbsolutePath.make(globalService.config)
          const candidates = ConfigDiscovery.names.map((name) => path.join(directory, name))
          const filepath = (yield* Effect.filter(candidates, fs.isFile)).at(-1) ?? path.join(directory, "vaxon.jsonc")
          const text = (yield* fs.readFileStringSafe(filepath)) ?? "{}\n"
          const updated = yield* Effect.try({
            try: () => applyPatch(text, patch),
            catch: (cause) => new FSUtil.FileSystemError({ method: "config.update", cause }),
          })
          yield* fs.writeWithDirs(filepath, updated.endsWith("\n") ? updated : `${updated}\n`)
          yield* reload().pipe(
            Effect.provide(context),
            Effect.catchCause((cause) => Effect.logError("failed to reload config", { cause })),
          )
        },
        (effect) => updateLock.withPermit(effect),
      )

      // [lean] see the interface
      const usable = () =>
        configs.filter((entry) => {
          const name = entry.path ?? names.get(entry)
          return entry.type !== "document" || name === undefined || !broken.has(name)
        })
      const trusting = trust && {
        question: Effect.sync(() => guard?.waiting?.question),
        allow: (hash: string) =>
          reloadLock.withPermit(
            Effect.gen(function* () {
              yield* reloadUnlocked()
              if (guard?.enabled && !guard.waiting) return guard.hash === hash
              if (guard?.waiting?.question?.hash !== hash) return false
              yield* trust.approve(hash)
              yield* reloadUnlocked()
              return true
            }).pipe(
              Effect.provide(context),
              Effect.catchCause((cause) =>
                Effect.logError("failed to keep the answer for a project", { cause }).pipe(Effect.as(false)),
              ),
            ),
          ),
        keep: <E, R>(file: string, text: string, write: Effect.Effect<void, E, R>) =>
          reloadLock.withPermit(
            Effect.gen(function* () {
              const before = guard?.enabled && !(yield* trust.own(file)) ? yield* unchanged(trust) : undefined
              yield* write
              if (!before) return
              yield* trust
                .approve(trust.after(before, file, text))
                .pipe(Effect.catch((error) => Effect.logError("failed to keep the answer for a project", { error })))
            }),
          ),
        view: Effect.gen(function* () {
          const current = guard
          if (!current?.enabled || (yield* unchanged(trust))) return { held: false, entries: usable() }
          if (!current.waiting) yield* requestReload
          const theirs = new Set<Entry>([...current.direct, ...current.folders])
          return { held: theirs.size > 0, entries: usable().filter((entry) => !theirs.has(entry)) }
        }),
      }

      return Service.of({
        entries: Effect.fnUntraced(function* () {
          return usable()
        }),
        ...(trusting ? { trust: trusting } : {}), // [lean]
        // [lean] see the interface
        files: () => Effect.sync(() => ({ entries: configs, broken, names })),
        compatibility: () =>
          Effect.all({
            claude: Effect.filter(sources.claude, fs.isDir),
            agents: Effect.filter(sources.agents, fs.isDir),
          }),
        changes: () => Stream.fromPubSub(updates),
        // [lean] see the interface
        reload: () =>
          reload().pipe(
            Effect.provide(context),
            Effect.catchCause((cause) => Effect.logError("failed to reload config", { cause })),
          ),
        update,
        integration: Effect.fn("Config.integration")(
          function* (integrationID, document) {
            if (!isDeepStrictEqual(integrations.get(integrationID), document)) {
              const previous = integrations.get(integrationID)
              integrations.delete(integrationID)
              if (document) integrations.set(integrationID, document)
              const failed = yield* reloadUnlocked().pipe(
                Effect.provide(context),
                Effect.as(false),
                Effect.catchCause((cause) =>
                  Effect.logError("failed to reload integration config", { integrationID, cause }).pipe(
                    Effect.as(true),
                  ),
                ),
              )
              if (failed) {
                integrations.delete(integrationID)
                if (previous) integrations.set(integrationID, previous)
                // Fail closed with a stripped policies-only document so a failed reload never registers denied providers.
                return document ? ConfigIntegration.result(document, false) : { _tag: "Cleared" as const }
              }
            }
            return integrationResults.get(integrationID) ?? { _tag: "Cleared" as const }
          },
          (effect) => reloadLock.withPermit(effect),
        ),
      })
    }),
  )

export function configured(options?: Options) {
  return makeLocationNode({
    service: Service,
    layer: layer(options),
    deps: [
      Watcher.node,
      Bus.node,
      EnvironmentHost.node,
      FSUtil.node,
      Global.node,
      Location.node,
      Credential.node,
      WellKnown.node,
      AppProcess.node,
      App.node,
    ],
  })
}

export const node = configured()

function applyPatch(text: string, patch: Patch) {
  const withShell = patch.shell !== undefined ? editConfigJson(text, ["shell"], patch.shell ?? undefined) : text
  const withAgents = patch.agents
    ? Object.entries(patch.agents).reduce(
        (current, [id, agent]) =>
          agent.model === undefined ? current : applyAgentModelPatch(current, id, agent.model),
        withShell,
      )
    : withShell
  if (patch.experimental?.mcp_apps === undefined) return withAgents
  return editConfigJson(withAgents, ["experimental", "mcp_apps"], patch.experimental.mcp_apps ?? undefined)
}

function applyAgentModelPatch(text: string, id: string, model: string | null) {
  const parsed: unknown = parse(text, [], { allowTrailingComma: true })
  if (!isRecord(parsed)) return model !== null ? editConfigJson(text, ["agents", id, "model"], model) : text
  const nativeAgent = ownRecord(parsed.agents, id)
  const legacyRoots = legacyAgentRoots(parsed, id)

  // Edit legacy V1 `agent.<id>` / `mode.<id>` entries in place when no native `agents.<id>` exists,
  // avoiding a duplicate native block that would silently shadow later edits to the legacy entry.
  if (!nativeAgent && legacyRoots.length > 0) {
    if (model !== null) {
      const target = legacyRoots[0]!
      const entry = ownRecord(parsed[target], id)!
      const [base, variant] = splitModelVariant(model)
      const withModel = editConfigJson(text, [target, id, "model"], base)
      if (variant) return editConfigJson(withModel, [target, id, "variant"], variant)
      return Object.hasOwn(entry, "variant") ? editConfigJson(withModel, [target, id, "variant"], undefined) : withModel
    }

    const cleared = legacyRoots.reduce((current, root) => {
      const entry = ownRecord(parsed[root], id)
      const withoutModel =
        entry && Object.hasOwn(entry, "model") ? editConfigJson(current, [root, id, "model"], undefined) : current
      const withoutVariant =
        entry && Object.hasOwn(entry, "variant")
          ? editConfigJson(withoutModel, [root, id, "variant"], undefined)
          : withoutModel
      return pruneEmptyObjectPath(withoutVariant, [root, id])
    }, text)
    if (id === "title" && typeof parsed.small_model === "string")
      return editConfigJson(cleared, ["agents", "title"], {})
    return cleared
  }

  if (model !== null) return editConfigJson(text, ["agents", id, "model"], model)

  const withoutModel =
    nativeAgent && Object.hasOwn(nativeAgent, "model") ? editConfigJson(text, ["agents", id, "model"], undefined) : text
  // Keep an explicit native `agents.<id>` when legacy V1 keys still supply a model (such as `small_model`
  // for `title`, or a legacy block alongside a native one) without deleting the legacy keys.
  if (hasLegacyAgentModel(parsed, id))
    return nativeAgent ? withoutModel : editConfigJson(withoutModel, ["agents", id], {})
  return nativeAgent ? pruneEmptyObjectPath(withoutModel, ["agents", id]) : withoutModel
}

function ownRecord(parent: unknown, key: string) {
  if (!isRecord(parent) || !Object.hasOwn(parent, key)) return undefined
  const value = parent[key]
  return isRecord(value) ? value : undefined
}

function legacyAgentRoots(parsed: Record<string, unknown>, id: string): readonly ("mode" | "agent")[] {
  // `mode` outranks `agent` in ConfigNormalize, so list it first.
  const roots: ("mode" | "agent")[] = []
  if (ownRecord(parsed.mode, id)) roots.push("mode")
  if (ownRecord(parsed.agent, id)) roots.push("agent")
  return roots
}

function hasLegacyAgentModel(parsed: Record<string, unknown>, id: string) {
  if (id === "title" && typeof parsed.small_model === "string") return true
  return legacyAgentRoots(parsed, id).some((root) => ownRecord(parsed[root], id)?.model !== undefined)
}

function splitModelVariant(model: string): readonly [string, string | undefined] {
  const hash = model.indexOf("#")
  if (hash === -1) return [model, undefined]
  return [model.slice(0, hash), model.slice(hash + 1) || undefined]
}

function pruneEmptyObjectPath(text: string, [rootKey, childKey]: readonly [string, string]) {
  const parsed: unknown = parse(text, [], { allowTrailingComma: true })
  if (!isRecord(parsed)) return text
  const root = parsed[rootKey]
  if (!isRecord(root)) return text
  const child = root[childKey]
  const emptyChild = isRecord(child) && Object.keys(child).length === 0
  const withoutChild = emptyChild ? editConfigJson(text, [rootKey, childKey], undefined) : text
  const remaining = Object.keys(root).filter((key) => key !== childKey || !emptyChild)
  return remaining.length === 0 ? editConfigJson(withoutChild, [rootKey], undefined) : withoutChild
}

function editConfigJson(text: string, jsonPath: string[], value: unknown) {
  if (value === undefined && !hasConfigPath(text, jsonPath)) return text
  return applyEdits(text, modify(text, jsonPath, value, { formattingOptions: { tabSize: 2, insertSpaces: true } }))
}

function hasConfigPath(text: string, jsonPath: string[]) {
  let current: unknown = parse(text, [], { allowTrailingComma: true })
  for (const segment of jsonPath) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return false
    current = current[segment]
  }
  return true
}
