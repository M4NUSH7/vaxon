import { Plugin } from "@vaxon/plugin/tui"
import { createMermaidCodeBlockRenderer } from "./markdown.js"
import { resolveVaxonDiagramPalette } from "./palette.js"

export default Plugin.define({
  id: "vaxon.merman",
  setup(context) {
    context.markdown.registerCodeBlockRenderer(
      "mermaid",
      createMermaidCodeBlockRenderer(context.renderer, () => ({
        colors: resolveVaxonDiagramPalette(context.theme, context.themeMode),
      })),
    )
  },
})
