import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import tailwind from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import { viteSingleFile } from "vite-plugin-singlefile"
import { fingerprint } from "./fingerprint"

// The tool sends the page from `shell.json`: one file without any other address, so it needs no build when it starts.
export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    react(),
    tailwind(),
    viteSingleFile(),
    {
      name: "shell",
      async closeBundle() {
        const html = await readFile(path.join(import.meta.dirname, "dist/index.html"), "utf8")
        const shell = { source: await fingerprint(), html }
        await writeFile(path.join(import.meta.dirname, "shell.json"), `${JSON.stringify(shell)}\n`)
      },
    },
  ],
  resolve: { alias: { "@": path.join(import.meta.dirname, "app") } },
  build: { emptyOutDir: true, chunkSizeWarningLimit: 4000 },
})
