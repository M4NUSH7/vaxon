import { Agent } from "@vaxon/core/agent"
import { App } from "@vaxon/core/app"
import { Artifact } from "@vaxon/core/artifact"
import { BlobStore } from "@vaxon/core/blob-store"
import { AISDK } from "@vaxon/core/aisdk"
import { Automation } from "@vaxon/core/automation"
import { Command } from "@vaxon/core/command"
import { Config } from "@vaxon/core/config"
import { Credential } from "@vaxon/core/credential"
import { Database } from "@vaxon/core/database/database"
import { aiHttpClient } from "@vaxon/core/effect/app-node-platform"
import { Environment } from "@vaxon/core/environment/index"
import { FileAccess } from "@vaxon/core/file-access"
import { Flag } from "@vaxon/core/flag"
import { LayerNodePlatform } from "@vaxon/util/effect/app-node-platform"
import { AppProcess } from "@vaxon/util/process"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { Bus } from "@vaxon/core/bus"
import { FileSystem } from "@vaxon/core/filesystem"
import { FSUtil } from "@vaxon/util/fs-util"
import { Global } from "@vaxon/util/global"
import { Form } from "@vaxon/core/form"
import { Generate } from "@vaxon/core/generate"
import { InstructionDiscovery } from "@vaxon/core/instruction-discovery"
import { Identity } from "@vaxon/core/identity"
import { Integration } from "@vaxon/core/integration"
import { Job } from "@vaxon/core/job"
import { KV } from "@vaxon/core/kv"
import { Location } from "@vaxon/core/location"
import { Machines } from "@vaxon/core/machine/machines"
import { Mcp } from "@vaxon/core/mcp/index"
import { Model } from "@vaxon/core/model"
import { ModelsDev } from "@vaxon/core/models-dev"
import { Npm } from "@vaxon/util/npm"
import { Plugin } from "@vaxon/core/plugin"
import { PluginHooks } from "@vaxon/core/plugin/hooks"
import { ClaudeWebSearch } from "@vaxon/core/plugin/provider/claude-agent/claude/websearch"
import { ProviderRefresh } from "@vaxon/core/plugin/provider/refresh"
import { Provider } from "@vaxon/core/provider"
import { PushList } from "@vaxon/core/push/list"
import { PushSender } from "@vaxon/core/push/sender"
import { Session } from "@vaxon/core/session"
import { SessionInbox } from "@vaxon/core/session/inbox"
import { SessionRunnerModel } from "@vaxon/core/session/runner/model"
import { SharedCache } from "@vaxon/core/shared-cache"
import { InstructionEntry } from "@vaxon/core/session/instruction-entry"
import { PersistentPty } from "@vaxon/core/persistent-pty"
import { LocationServiceMap } from "@vaxon/core/location-service-map"
import { AppNodeBuilder } from "@vaxon/core/effect/app-node-builder"
import { Permission } from "@vaxon/core/permission"
import { Reference } from "@vaxon/core/reference"
import { Rpc } from "@vaxon/core/rpc"
import { Skill } from "@vaxon/core/skill"
import { SkillDiscovery } from "@vaxon/core/skill/discovery"
import { Watcher } from "@vaxon/core/filesystem/watcher"
import { Tool } from "@vaxon/core/tool"
import { Vcs } from "@vaxon/core/vcs"
import { VideoGeneration } from "@vaxon/core/video-generation"
import { WebSearch } from "@vaxon/core/websearch"
import { Worktree } from "@vaxon/core/worktree"
import { WorktreeStrategies } from "@vaxon/core/worktree/strategies"
import { Effect, Layer } from "effect"
import { tempLocationLayer } from "../fixture/location"
import { emptyMcpLayer } from "../fixture/mcp"
import { offlineModels } from "../fixture/models"

const npmLayer = Layer.succeed(
  Npm.Service,
  Npm.Service.of({
    add: (name) => Effect.succeed({ directory: "", name }),
    resolve: (name) => Effect.succeed({ directory: "", name }),
    check: () => Effect.succeed(false),
    update: (name) => Effect.succeed({ directory: "", name }),
    follows: () => Effect.succeed(false),
    reject: () => Effect.succeed(false),
    which: () => Effect.undefined,
  }),
)

const generateLayer = Layer.succeed(
  Generate.Service,
  Generate.Service.of({
    text: () => Effect.succeed(""),
    speech: () => Effect.die("unused"),
    image: () => Effect.die("unused"),
    decisions: () => Effect.die("unused"),
    transcription: () => Effect.die("unused"),
    video: {
      start: () => Effect.die("unused"),
      status: () => Effect.die("unused"),
      result: () => Effect.die("unused"),
      cancel: () => Effect.die("unused"),
    },
  }),
)

const configLayer = Config.testLayer()

const permissionLayer = Layer.succeed(
  Permission.Service,
  Permission.Service.of({
    close: Effect.void,
    ask: (input) => Effect.succeed({ id: input.id ?? Permission.ID.create(), effect: "ask" }),
    assert: () => Effect.void,
    assertNotDenied: () => Effect.void,
    allows: () => Effect.succeed(false),
    reply: () => Effect.void,
    get: () => Effect.succeed(undefined),
    forSession: () => Effect.succeed([]),
    list: () => Effect.succeed([]),
    nested: () => Effect.void,
  }),
)

export const makePluginTestLayer = (
  permission = permissionLayer,
  generate = generateLayer,
  replacements: LayerNode.Replacements = [],
) =>
  AppNodeBuilder.build(
    LayerNode.group([
      App.node,
      AppProcess.node,
      FileSystem.node,
      FSUtil.node,
      Location.node,
      Npm.node,
      Credential.node,
      Config.node,
      Flag.node,
      Database.node,
      Environment.node,
      FileAccess.node,
      Global.node,
      Bus.node,
      Form.node,
      Generate.node,
      LayerNodePlatform.httpClient,
      aiHttpClient,
      Plugin.node,
      ProviderRefresh.node,
      Agent.node,
      Artifact.node,
      AISDK.node,
      Automation.node,
      BlobStore.node,
      ClaudeWebSearch.node,
      Provider.node,
      Model.node,
      ModelsDev.node,
      Command.node,
      InstructionDiscovery.node,
      Identity.node,
      Integration.node,
      Job.node,
      KV.node,
      Machines.node,
      Mcp.node,
      SessionInbox.node,
      Session.node,
      SessionRunnerModel.node,
      SharedCache.node,
      InstructionEntry.node,
      PersistentPty.node,
      LocationServiceMap.node,
      Permission.node,
      PluginHooks.node,
      PushList.node,
      PushSender.node,
      Reference.node,
      Rpc.node,
      Skill.node,
      SkillDiscovery.node,
      Tool.node,
      Vcs.node,
      VideoGeneration.node,
      Watcher.node,
      WebSearch.node,
      Worktree.node,
      WorktreeStrategies.node,
    ]),
    [
      Location.node.replace(tempLocationLayer),
      Npm.node.replace(npmLayer),
      Config.node.replace(configLayer),
      Mcp.node.replace(emptyMcpLayer),
      Generate.node.replace(generate),
      Permission.node.replace(permission),
      offlineModels,
      ...replacements,
    ],
  ).pipe(Layer.provideMerge(configLayer))

export const PluginTestLayer = makePluginTestLayer()
