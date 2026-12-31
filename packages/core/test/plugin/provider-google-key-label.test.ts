import { expect } from "bun:test"
import { Effect } from "effect"
import { Integration } from "@vaxon/core/integration"
import { Plugin } from "@vaxon/core/plugin"
import { PluginHost } from "@vaxon/core/plugin/host"
import { ProviderPlugins } from "@vaxon/core/plugin/provider"
import { GoogleKeyLabelPlugin } from "@vaxon/core/plugin/provider/google-key-label"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const google = Integration.ID.make("google")

it.effect("Google offers a Gemini API key and no plan sign-in", () =>
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    yield* integrations.transform((editor) => {
      editor.update(google, (integration) => {
        integration.name = "Google"
      })
      editor.method.update({ integrationID: google, method: { type: "key", label: "API key" } })
    })
    const host = yield* PluginHost.make(yield* Plugin.Service, "test")
    yield* GoogleKeyLabelPlugin.effect(host)
    const integration = yield* integrations.get(google)
    expect(integration?.name).toBe("Gemini API key")
    expect(integration?.methods).toEqual([{ type: "key", label: "Gemini API key" }])
    expect(ProviderPlugins).toContain(GoogleKeyLabelPlugin)
    expect(ProviderPlugins.map((plugin) => plugin.id).filter((id) => id.includes("google-ai-plan"))).toEqual([])
  }),
)
