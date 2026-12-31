export * as LeanAskDocs from "./docs.js"

import path from "node:path"
import { Effect } from "effect"
import type { Access, Source } from "../source.js"
import { LeanAskFiles } from "./files.js"

const ENDINGS = new Set([".md", ".mdx", ".txt", ".rst", ".adoc"])

/** Whether a file belongs to the documents; every other file belongs to the code. */
export const isDocument = (file: string) => ENDINGS.has(path.extname(file).toLowerCase())

/** `files` are the names of the project's files relative to `root`. */
export const docs = (root: string, files: Effect.Effect<readonly string[]>, access: Access): Source => ({
  name: "docs",
  holds: "the project's documents: plans, decisions, guides and README files",
  find: (queries, path) =>
    LeanAskFiles.search({
      root,
      files: Effect.map(files, (names) => names.filter(isDocument)),
      queries,
      path,
      mayRead: access.mayRead,
    }),
})
