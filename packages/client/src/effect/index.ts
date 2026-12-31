// TODO: Keep additional network capabilities inside Schema and Protocol as the client grows; /effect must never import
// Core or Server. Preserve these datatype exports so internal model reorganizations do not require caller migrations.
import type { Effect } from "effect"
import type { Vaxon } from "./client.js"

export * from "./generated/index"
export { Vaxon } from "./client.js"
export type {
  AgentApi,
  AppApi,
  CommandApi,
  ConfigApi,
  EventApi,
  IntegrationApi,
  ModelApi,
  PluginApi,
  ProviderApi,
  ReferenceApi,
  RpcApi,
  RpcClient,
  WebSearchApi,
  SessionApi,
  SkillApi,
} from "./api.js"
export { Agent } from "@vaxon/schema/agent"
export { Command } from "@vaxon/schema/command"
export { Config } from "@vaxon/schema/config"
export { Credential } from "@vaxon/schema/credential"
export { Event } from "@vaxon/schema/event"
export { EventLog } from "@vaxon/schema/event-log"
export { FileSystem } from "@vaxon/schema/filesystem"
export { Form } from "@vaxon/schema/form"
export { Integration } from "@vaxon/schema/integration"
export { Location } from "@vaxon/schema/location"
export { Model } from "@vaxon/schema/model"
export { Permission } from "@vaxon/schema/permission"
export { PermissionSaved } from "@vaxon/schema/permission-saved"
export { Project } from "@vaxon/schema/project"
export { Worktree } from "@vaxon/schema/worktree"
export { Vcs } from "@vaxon/schema/vcs"
export { Provider } from "@vaxon/schema/provider"
export { Pty } from "@vaxon/schema/pty"
export { Question } from "@vaxon/schema/question"
export { Reference } from "@vaxon/schema/reference"
export { WebSearch } from "@vaxon/schema/websearch"
export { AbsolutePath, RelativePath } from "@vaxon/schema/schema"
export { Session } from "@vaxon/schema/session"
export { SessionInbox } from "@vaxon/schema/session-inbox"
export { SessionMessage } from "@vaxon/schema/session-message"
export { Skill } from "@vaxon/schema/skill"
export { Prompt } from "@vaxon/schema/prompt"
export { PromptInput } from "@vaxon/schema/prompt-input"
export type { VaxonEvent } from "@vaxon/protocol/groups/event"
export type VaxonClient = Effect.Success<ReturnType<typeof Vaxon.make>>
