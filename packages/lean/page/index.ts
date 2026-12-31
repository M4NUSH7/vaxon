export * as LeanPage from "./index.js"

import { Effect } from "effect"
import type { Page } from "../src/pages.js"
import { answer } from "./data.js"
import built from "./shell.json" with { type: "json" }

export { register } from "./data.js"

export const page: Page = {
  shell: () => Effect.succeed({ type: "text/html; charset=utf-8", body: built.html }),
  data: answer,
}
