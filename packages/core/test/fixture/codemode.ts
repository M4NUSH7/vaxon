import { CodeModeTool } from "@vaxon/core/codemode/tool"
import { AppNodeBuilder } from "@vaxon/core/effect/app-node-builder"
import { Environments } from "@vaxon/core/environments"
import { Environment } from "@vaxon/core/environment/index"
import { FileAccess } from "@vaxon/core/file-access"
import { FileMutation } from "@vaxon/core/file-mutation"
import { FileWrite } from "@vaxon/core/file-write"
import { Flag } from "@vaxon/core/flag"
import { Formatter } from "@vaxon/core/formatter"
import { Location } from "@vaxon/core/location"
import { Machines } from "@vaxon/core/machine/machines"
import { Permission } from "@vaxon/core/permission"
import { AbsolutePath } from "@vaxon/core/schema"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { Effect, Layer } from "effect"
import { permissionLayer } from "../lib/permission"
import { type EnvironmentFilesTransform, hostEnvironmentLayer, transformEnvironmentFiles } from "./environment"
import { location } from "./location"

export interface CodeModeServiceOptions {
  readonly environment?: Layer.Layer<Environment.Service>
  readonly machines?: ReadonlyArray<Environment.Interface>
  readonly flags?: boolean
}

/** What a session at `directory` gives Code Mode with `full_codemode`: its Location and file services on the host. */
export const codeModeServices = (
  directory: string,
  permission: Partial<Permission.Interface> = { assert: () => Effect.void },
  formatter: Formatter.Interface["file"] = () => Effect.succeed(false),
  files?: EnvironmentFilesTransform,
  options?: CodeModeServiceOptions,
) => {
  const peers = options?.machines ?? []
  const peer = (id: Environment.ID) => peers.find((item) => item.id === id)
  const find = (id: Environment.ID) => {
    const found = peer(id)
    return found ? Effect.succeed(found) : Effect.fail(new Machines.NotFound({ machine: id }))
  }
  const enabled = options?.flags ?? peers.length > 0
  return Effect.runSync(
    CodeModeTool.services.pipe(
      Effect.provide(
        AppNodeBuilder.build(
          LayerNode.group([Environment.node, FileAccess.node, FileMutation.node, FileWrite.node, Location.node]),
          [
            Environment.node.replace(
              options?.environment ?? (files ? transformEnvironmentFiles(files) : hostEnvironmentLayer),
            ),
            Location.node.replace(
              Layer.succeed(
                Location.Service,
                Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
              ),
            ),
            Formatter.node.replace(Layer.mock(Formatter.Service, { file: formatter })),
            Flag.node.replace(
              Layer.mock(Flag.Service, {
                enabled: () => Effect.succeed(enabled),
                current: () => Flag.resolve({ entries: [], channel: "release" }),
              }),
            ),
            Environments.node.replace(
              Layer.mock(Environments.Service, {
                get: (id) => {
                  const found = peer(id)
                  return Effect.succeed(found ?? Environment.unavailable(id, new Machines.NotFound({ machine: id })))
                },
                lookup: find,
                has: (id) => Effect.succeed(id === Environment.localID || peer(id) !== undefined),
                availability: (id) => {
                  const found = peer(id)
                  return Effect.succeed(
                    found && !found.available
                      ? { _tag: "Unavailable" as const, error: new Error(`Machine "${id}" is offline`) }
                      : { _tag: "Ready" as const },
                  )
                },
              }),
            ),
            Permission.node.replace(permissionLayer(permission)),
          ],
        ),
      ),
    ),
  )
}
