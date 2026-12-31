export * as Lean from "./lean.js"

import type { Context } from "@vaxon/plugin/effect/plugin"
import type { Tool } from "@vaxon/schema/tool"
import type { Effect, Scope, Stream } from "effect"
import type { AgentFile } from "./agent-file.js"
import type { NotCleanedError } from "./runtime.js"
import type { Environment, Services } from "./services.js"
import type { Settings, Source } from "./settings.js"

export interface Folders {
  /** Root of the project. */
  readonly project: string
  /** `.lean` of the project: session files, index and memory. */
  readonly lean: string
  /** The tool's own data folder, shared by all projects. */
  readonly data: string
}

export interface Allowance {
  readonly providerID: string
  readonly window: "rolling" | "weekly" | "monthly"
  /** How full it is, 0 to 1. */
  readonly used: number
  /** When it is empty again, in milliseconds since 1970. */
  readonly resetsAt?: number
}

export interface FileChange {
  readonly path: string
  readonly patch: string
  readonly additions: number
  readonly deletions: number
}

/** What the engine lends to the features beyond the plugin interface. */
export interface Host {
  /** How full each window of the user's subscription is; empty without one. */
  readonly allowances: () => Effect.Effect<readonly Allowance[]>
  /** Changes all files or none, after one approval of the whole diff; `apply` returns the new text of each changed path. */
  readonly changeFiles: <E>(
    paths: readonly string[],
    context: Tool.Context,
    apply: (texts: ReadonlyMap<string, string>) => Effect.Effect<ReadonlyMap<string, string>, E>,
  ) => Effect.Effect<readonly FileChange[], E | Tool.Error>
}

/** What every feature gets. */
export interface Lean {
  /** The plugin interface: hooks, tools, events, sessions, models, decision models. */
  readonly ctx: Context
  readonly host: Host
  readonly folders: Folders
  /** The settings in force now; read them when they are needed, never keep them. */
  readonly settings: () => Settings
  /** The same with `{env:NAME}` and `{file:...}` as written. Whatever is shown or stored takes these. */
  readonly shown: () => Settings
  /** Every change of the settings from now on. */
  readonly changes: Stream.Stream<Settings>
  /** Other features. One that is off answers with nothing. Read it at the time of use: `lean.services.log.write(...)`. */
  readonly services: Services
  /** Puts this feature's own service in place until the feature is switched off. */
  readonly provide: <Name extends keyof Services>(
    name: Name,
    service: Services[Name],
  ) => Effect.Effect<void, never, Scope.Scope>
  /** The `.jsonc` file an agent came from; nothing for other agents. */
  readonly agentFile: (agent: string) => AgentFile | undefined
  /**
   * The environment for a command that a feature starts itself. Without `keys.enabled` it comes back as it is; with it,
   * the command must not start when this fails.
   */
  readonly environment: (target: "check", env: Environment) => Effect.Effect<Environment, NotCleanedError>
  /**
   * The model the user last picked by hand in a session, as `provider/model#effort`; nothing for a default. While
   * there is one, the router leaves the session's model alone, also when that is another model. For the router only: it
   * must never reach a request to a provider.
   */
  readonly picked: (session: string) => Effect.Effect<string | undefined>
  /**
   * What a person typed for a message, with secrets removed: the only source of a `user` line. It answers once per
   * message, and with nothing for every other origin and in a session with a parent.
   */
  readonly typed: (session: string, message: string) => Effect.Effect<string | undefined>
  /** Settings files, for the parts that write them. A refused value is explained and changes nothing. */
  readonly writeSetting: (
    target: Source["scope"],
    path: readonly string[],
    value: unknown,
  ) => Effect.Effect<readonly string[]>
}

/** Called when the feature is switched on. Everything it adds ends with the scope, when it is switched off. */
export type Register = (lean: Lean) => Effect.Effect<void, never, Scope.Scope>
