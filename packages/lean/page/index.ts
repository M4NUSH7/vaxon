export * as LeanPage from "./index.js"

import { Effect } from "effect"
import type { Register } from "../src/lean.js"
import type { Page } from "../src/pages.js"

export const register: Register = () => Effect.void

const PLACEHOLDER = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Vaxon observability</title></head>
  <body><main><h1>Observability</h1><p>There is nothing to show yet.</p></main></body>
</html>
`

export const page: Page = {
  shell: () => Effect.succeed({ type: "text/html; charset=utf-8", body: PLACEHOLDER }),
  data: () => Effect.succeed(undefined),
}
