import { define } from "@vaxon/plugin/effect/plugin"
import { Effect } from "effect"
import { Integration } from "../../integration.js"

// [lean] Stock sets this label in its Google plan sign-in, which Google allows only in apps it lists.
export const GoogleKeyLabelPlugin = define({
  id: "vaxon.provider.google-key-label",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.integration.transform((editor) => {
      const google = Integration.ID.make("google")
      if (!editor.get(google)) return
      editor.update(google, (integration) => {
        integration.name = "Gemini API key"
      })
      const key = editor.method
        .list(google)
        .find((method): method is Extract<typeof method, { type: "key" }> => method.type === "key")
      if (key) editor.method.update({ integrationID: google, method: { ...key, label: "Gemini API key" } })
    })
  }),
})
