import { NodeFileSystem } from "@effect/platform-node"
import { compile, emitEffectImported, emitEffectShape, emitPromise, write } from "@vaxon/httpapi-codegen"
import {
  ClientApi,
  clientNamespace,
  deprecatedClientPaths,
  effectOmitEndpoints,
  groupNames,
  promiseOmitEndpoints,
} from "@vaxon/protocol/client"
import { Agent } from "@vaxon/schema/agent"
import { Artifact } from "@vaxon/schema/artifact"
import { Automation } from "@vaxon/schema/automation"
import { BlobStore } from "@vaxon/schema/blob-store"
import { Command } from "@vaxon/schema/command"
import { Config } from "@vaxon/schema/config"
import { Credential } from "@vaxon/schema/credential"
import { Event } from "@vaxon/schema/event"
import { EventLog } from "@vaxon/schema/event-log"
import { FileDiff } from "@vaxon/schema/file-diff"
import { FileSystem } from "@vaxon/schema/filesystem"
import { Form } from "@vaxon/schema/form"
import { Generate } from "@vaxon/schema/generate"
import { Instruction } from "@vaxon/schema/instruction"
import { InstructionEntry } from "@vaxon/schema/instruction-entry"
import { Integration } from "@vaxon/schema/integration"
import { Job } from "@vaxon/schema/job"
import { Location } from "@vaxon/schema/location"
import { Mcp } from "@vaxon/schema/mcp"
import { Model } from "@vaxon/schema/model"
import { Money } from "@vaxon/schema/money"
import { Permission } from "@vaxon/schema/permission"
import { PermissionSaved } from "@vaxon/schema/permission-saved"
import { Plugin } from "@vaxon/schema/plugin"
import { Project } from "@vaxon/schema/project"
import { Worktree } from "@vaxon/schema/worktree"
import { AgentAttachment, FileAttachment, Prompt, PromptMention } from "@vaxon/schema/prompt"
import { PromptInput } from "@vaxon/schema/prompt-input"
import { Provider } from "@vaxon/schema/provider"
import { Pty } from "@vaxon/schema/pty"
import { Push } from "@vaxon/schema/push"
import { PtyTicket } from "@vaxon/schema/pty-ticket"
import { Question } from "@vaxon/schema/question"
import { Reference } from "@vaxon/schema/reference"
import { AbsolutePath, RelativePath } from "@vaxon/schema/schema"
import { Session } from "@vaxon/schema/session"
import { SessionAsset } from "@vaxon/schema/session-asset"
import { SessionContextUsage } from "@vaxon/schema/session-context-usage"
import { SessionMessage } from "@vaxon/schema/session-message"
import { SessionInbox } from "@vaxon/schema/session-inbox"
import { Shell } from "@vaxon/schema/shell"
import { Skill } from "@vaxon/schema/skill"
import { Snapshot } from "@vaxon/schema/snapshot"
import { UsageLimits } from "@vaxon/schema/usage-limits"
import { Vcs } from "@vaxon/schema/vcs"
import { WebSearch } from "@vaxon/schema/websearch"
import { Workspace } from "@vaxon/schema/workspace"
import { Effect, Schema } from "effect"
import { fileURLToPath } from "url"

const promiseContract = compile(ClientApi, {
  groupNames,
  omitEndpoints: promiseOmitEndpoints,
  namespace: clientNamespace,
  aliases: deprecatedClientPaths,
})
const effectContract = compile(ClientApi, {
  groupNames,
  omitEndpoints: effectOmitEndpoints,
  namespace: clientNamespace,
  aliases: deprecatedClientPaths,
})
const effectTypeReferences = [
  ...namespaceTypes("Agent", "@vaxon/schema/agent", Agent),
  ...namespaceTypes("Artifact", "@vaxon/schema/artifact", Artifact),
  ...namespaceTypes("BlobStore", "@vaxon/schema/blob-store", BlobStore),
  ...namespaceTypes("Automation", "@vaxon/schema/automation", Automation),
  ...namespaceTypes("Command", "@vaxon/schema/command", Command),
  ...namespaceTypes("Config", "@vaxon/schema/config", Config),
  ...namespaceTypes("Credential", "@vaxon/schema/credential", Credential),
  ...namespaceTypes("Event", "@vaxon/schema/event", Event),
  ...namespaceTypes("EventLog", "@vaxon/schema/event-log", EventLog),
  ...namespaceTypes("FileDiff", "@vaxon/schema/file-diff", FileDiff),
  ...namespaceTypes("FileSystem", "@vaxon/schema/filesystem", FileSystem),
  ...namespaceTypes("Form", "@vaxon/schema/form", Form),
  ...namespaceTypes("Generate", "@vaxon/schema/generate", Generate),
  ...namespaceTypes("Instruction", "@vaxon/schema/instruction", Instruction),
  ...namespaceTypes("InstructionEntry", "@vaxon/schema/instruction-entry", InstructionEntry),
  ...namespaceTypes("Integration", "@vaxon/schema/integration", Integration),
  ...namespaceTypes("Job", "@vaxon/schema/job", Job),
  typeReference("Location.PublicRef", "@vaxon/schema/location", Location.PublicRef),
  typeReference("Location.PublicInfo", "@vaxon/schema/location", Location.PublicInfo),
  ...namespaceTypes("Mcp", "@vaxon/schema/mcp", Mcp),
  ...namespaceTypes("Model", "@vaxon/schema/model", Model),
  ...namespaceTypes("Money", "@vaxon/schema/money", Money),
  ...namespaceTypes("Permission", "@vaxon/schema/permission", Permission),
  ...namespaceTypes("PermissionSaved", "@vaxon/schema/permission-saved", PermissionSaved),
  ...namespaceTypes("Plugin", "@vaxon/schema/plugin", Plugin),
  ...namespaceTypes("Project", "@vaxon/schema/project", Project),
  ...namespaceTypes("Worktree", "@vaxon/schema/worktree", Worktree),
  ...namespaceTypes("PromptInput", "@vaxon/schema/prompt-input", PromptInput),
  ...namespaceTypes("Provider", "@vaxon/schema/provider", Provider),
  ...namespaceTypes("Pty", "@vaxon/schema/pty", Pty),
  ...namespaceTypes("Push", "@vaxon/schema/push", Push),
  ...namespaceTypes("PtyTicket", "@vaxon/schema/pty-ticket", PtyTicket),
  ...namespaceTypes("Question", "@vaxon/schema/question", Question),
  ...namespaceTypes("Reference", "@vaxon/schema/reference", Reference),
  ...namespaceTypes("Session", "@vaxon/schema/session", Session),
  ...namespaceTypes("SessionAsset", "@vaxon/schema/session-asset", SessionAsset),
  ...namespaceTypes("SessionContextUsage", "@vaxon/schema/session-context-usage", SessionContextUsage),
  ...namespaceTypes("SessionMessage", "@vaxon/schema/session-message", SessionMessage),
  ...namespaceTypes("SessionInbox", "@vaxon/schema/session-inbox", SessionInbox),
  ...namespaceTypes("Shell", "@vaxon/schema/shell", Shell),
  ...namespaceTypes("Skill", "@vaxon/schema/skill", Skill),
  ...namespaceTypes("Snapshot", "@vaxon/schema/snapshot", Snapshot),
  ...namespaceTypes("UsageLimits", "@vaxon/schema/usage-limits", UsageLimits),
  ...namespaceTypes("Vcs", "@vaxon/schema/vcs", Vcs),
  ...namespaceTypes("WebSearch", "@vaxon/schema/websearch", WebSearch),
  ...namespaceTypes("Workspace", "@vaxon/schema/workspace", Workspace),
  typeReference("Prompt", "@vaxon/schema/prompt", Prompt),
  typeReference("PromptMention", "@vaxon/schema/prompt", PromptMention),
  typeReference("FileAttachment", "@vaxon/schema/prompt", FileAttachment),
  typeReference("AgentAttachment", "@vaxon/schema/prompt", AgentAttachment),
  typeReference("AbsolutePath", "@vaxon/schema/schema", AbsolutePath),
  typeReference("RelativePath", "@vaxon/schema/schema", RelativePath),
]

await Effect.runPromise(
  Effect.all(
    [
      write(
        emitPromise(promiseContract, {
          mutableOutputs: true,
        }),
        fileURLToPath(new URL("../src/promise/generated", import.meta.url)),
      ),
      write(
        emitEffectImported(effectContract, {
          module: "../../contract",
          api: "ClientApi",
          shapeModule: "../api/api.js",
        }),
        fileURLToPath(new URL("../src/effect/generated", import.meta.url)),
      ),
      write(
        emitEffectShape(effectContract, {
          typeReferences: effectTypeReferences,
          outputTypes: {
            "event.subscribe": {
              name: "VaxonEvent",
              import: 'import type { VaxonEvent } from "@vaxon/protocol/groups/event"',
            },
          },
        }),
        fileURLToPath(new URL("../src/effect/api", import.meta.url)),
      ),
    ],
    { concurrency: 3, discard: true },
  ).pipe(Effect.provide(NodeFileSystem.layer)),
)

function namespaceTypes(namespace: string, module: string, values: object) {
  return Object.entries(values).flatMap(([name, schema]) =>
    Schema.isSchema(schema) ? [typeReference(`${namespace}.${name}`, module, schema)] : [],
  )
}

function typeReference(name: string, module: string, schema: Schema.Top) {
  return {
    schema,
    name,
    import: `import type { ${name.split(".")[0]} } from ${JSON.stringify(module)}`,
  }
}
