export * as LeanAskFile from "./file.js"

import path from "node:path"
import { Effect } from "effect"
import type { Lean } from "../../lean.js"
import { LeanAskClean } from "../clean.js"
import type { Access, Found, Source } from "../source.js"
import { LeanAskFiles } from "./files.js"

/** The tool's own folder in a project, whose lines only the source `log` returns, because it looks who may see them. */
export const isLog = (file: string) => /(?:^|\/)\.lean(?:\/|$)/i.test(LeanAskFiles.slashed(file))
const LOG = 'only the source "log" reads it'

export const file = (lean: Pick<Lean, "folders">, access: Access): Source => ({
  name: "file",
  holds: "the one text that a path names: a large file or the stored output of a command",
  needsPath: true,
  find: (_queries, wanted) =>
    Effect.gen(function* () {
      const none = (why: string): Found => ({ passages: [], notSearched: [why] })
      if (wanted === undefined) return none("file: needs a path")
      const { project } = lean.folders
      const target = path.resolve(project, wanted)
      const ref = LeanAskFiles.below(project, target) ?? LeanAskFiles.slashed(target)
      const refused = Effect.fnUntraced(function* (name: string) {
        if (LeanAskFiles.secret(LeanAskFiles.slashed(name))) return LeanAskFiles.SECRET
        if (isLog(name)) return LOG
        return (yield* access.mayRead(name)) ? undefined : LeanAskFiles.REFUSED
      })
      const written = yield* refused(target)
      if (written) return none(`${ref}: ${written}`)
      const found = yield* LeanAskFiles.real(target)
      if (!found) return none(`${ref}: not there`)
      // The file behind a link needs a yes of its own; the project's folder may itself be reached by a link.
      const root = (yield* LeanAskFiles.real(project)) ?? project
      const inside = LeanAskFiles.below(root, found)
      const followed = yield* refused(inside === undefined ? found : path.join(project, inside))
      if (followed) return none(`${ref}: ${followed}`)
      const read = yield* Effect.tryPromise(() => LeanAskFiles.content(found)).pipe(
        Effect.orElseSucceed(() => ({ refused: "cannot be read" })),
      )
      if ("refused" in read) return none(`${ref}: ${read.refused}`)
      return { passages: [{ ref, firstLine: 1, text: LeanAskClean.text(read.text) }], notSearched: [] }
    }),
})
