export * as LeanAskCode from "./code.js"

import { Effect } from "effect"
import type { Access, Source } from "../source.js"
import { LeanAskDocs } from "./docs.js"
import { LeanAskFiles } from "./files.js"

/** `files` are the names of the project's files relative to `root`. */
export const code = (root: string, files: Effect.Effect<readonly string[]>, access: Access): Source => ({
  name: "code",
  holds: "the source code, tests and settings of the project",
  find: (queries, path) =>
    LeanAskFiles.search({
      root,
      files: Effect.map(files, (names) => names.filter((name) => !LeanAskDocs.isDocument(name))),
      queries,
      path,
      mayRead: access.mayRead,
    }),
})
