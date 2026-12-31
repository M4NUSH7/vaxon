import type { FileSystem } from "@vaxon/core/filesystem"
import { Bus } from "@vaxon/core/bus"
import { Image } from "@vaxon/core/image"
import { LocationServiceMap } from "@vaxon/core/location-service-map"
import { makeLocationServiceMap } from "./location-service-map"
import type { LocationServices } from "@vaxon/core/location-services"
import { Plugin } from "@vaxon/core/plugin"
import { PluginHooks } from "@vaxon/core/plugin/hooks"
import { Skill } from "@vaxon/core/skill"
import type { Location } from "@vaxon/schema/location"
import { makeGlobalNode } from "@vaxon/util/effect/app-node"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { Effect, Layer } from "effect"

// Plain-prompt unit fixtures use virtual directories.
export const promptLocationNode = makeGlobalNode({
  service: LocationServiceMap.Service,
  layer: Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      return yield* makeLocationServiceMap(
        (_ref: Location.Ref) =>
          LayerNode.compile(LayerNode.group([PluginHooks.node, Image.node, Skill.node, Plugin.node]), {
            replacements: [
              Bus.node.replace(Layer.succeed(Bus.Service, bus)),
              Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
            ],
          }) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
      )
    }),
  ),
  deps: [Bus.node],
})
