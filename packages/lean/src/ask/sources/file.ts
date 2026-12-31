export * as LeanAskFile from "./file.js"

import path from "node:path"
import fs from "node:fs/promises"
import { Effect } from "effect"
import type { Lean } from "../../lean.js"
import { LeanAskClean } from "../clean.js"
import type { Access, Found, Source } from "../source.js"
import { LeanAskFiles } from "./files.js"

/** The tool's own folder in a project, whose lines only the source `log` returns, because it looks who may see them. */
export const isLog = (file: string) => /(?:^|\/)\.lean(?:\/|$)/i.test(LeanAskFiles.slashed(file))
const LOG = 'only the source "log" reads it'
/** Where stored command outputs are, in this spelling only; each name starts with its session. */
const OUTPUT = ".lean/output/"

// [SOT:policy:ask-output] the one way into .lean/: a stored output of this session, a plain file reached by no link
const own = Effect.fnUntraced(function* (project: string, session: string, name: string) {
  if (!name.startsWith(`${session}-`) || !/^[\w.-]+\.log$/.test(name)) return undefined
  const root = yield* LeanAskFiles.real(project)
  const found = yield* LeanAskFiles.real(path.join(project, OUTPUT, name))
  if (!root || !found || found !== path.join(root, OUTPUT, name)) return undefined
  const plain = yield* Effect.tryPromise(() => fs.lstat(found)).pipe(
    Effect.map((info) => info.isFile() && info.nlink === 1),
    Effect.orElseSucceed(() => false),
  )
  return plain ? found : undefined
})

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
      const text = Effect.fnUntraced(function* (found: string) {
        const read = yield* Effect.tryPromise(() => LeanAskFiles.content(found)).pipe(
          Effect.orElseSucceed(() => ({ refused: "cannot be read" })),
        )
        if ("refused" in read) return none(`${ref}: ${read.refused}`)
        return { passages: [{ ref, firstLine: 1, text: LeanAskClean.text(read.text) }], notSearched: [] }
      })
      if (ref.startsWith(OUTPUT)) {
        // Another session's file, a link and a missing file get the same words.
        const found = yield* own(project, access.session, ref.slice(OUTPUT.length))
        if (!found) return none(`${ref}: not there`)
        if (!(yield* access.mayRead(target))) return none(`${ref}: ${LeanAskFiles.REFUSED}`)
        return yield* text(found)
      }
      const written = yield* refused(target)
      if (written) return none(`${ref}: ${written}`)
      const found = yield* LeanAskFiles.real(target)
      if (!found) return none(`${ref}: not there`)
      // The file behind a link needs a yes of its own; the project's folder may itself be reached by a link.
      const root = (yield* LeanAskFiles.real(project)) ?? project
      const inside = LeanAskFiles.below(root, found)
      const followed = yield* refused(inside === undefined ? found : path.join(project, inside))
      if (followed) return none(`${ref}: ${followed}`)
      return yield* text(found)
    }),
})
