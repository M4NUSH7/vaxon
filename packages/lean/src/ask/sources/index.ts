export * as LeanAskSources from "./index.js"

import { Effect } from "effect"
import type { Lean } from "../../lean.js"
import type { Access, Source } from "../source.js"
import { LeanAskCode } from "./code.js"
import { LeanAskDocs } from "./docs.js"
import { isLog, LeanAskFile } from "./file.js"
import { LeanAskLog } from "./log.js"
import { LeanAskMemory } from "./memory.js"

/** What a source is made from, for one call of the tool. */
export interface Given {
  readonly lean: Pick<Lean, "ctx" | "folders" | "services">
  readonly access: Access
  /** Names of the project's files; nothing when they could not be listed. */
  readonly files: Effect.Effect<readonly string[] | undefined>
}

export interface Entry {
  /** The feature that fills it; with that one off it holds nothing and is not asked. */
  readonly needs?: "memory" | "log"
  readonly make: (given: Given) => Source
}

/** A source of the project's files: without their names nothing was searched, and the log is not one of them. */
const listed =
  (make: (root: string, files: Effect.Effect<readonly string[]>, access: Access) => Source) =>
  (given: Given): Source => {
    const access: Access = {
      ...given.access,
      mayRead: (file) => (isLog(file) ? Effect.succeed(false) : given.access.mayRead(file)),
    }
    const over = (names: readonly string[]) => make(given.lean.folders.project, Effect.succeed(names), access)
    const source = over([])
    return {
      ...source,
      find: (queries, path) =>
        Effect.flatMap(given.files, (names) =>
          names
            ? over(names).find(queries, path)
            : Effect.succeed({ passages: [], notSearched: [`${source.name}: git could not list the project's files`] }),
        ),
    }
  }

// [SOT:registry:ask-sources] the one list of sources; a new one is a new file and one line here
export const ALL: readonly Entry[] = [
  { needs: "memory", make: ({ lean, access }) => LeanAskMemory.memory(lean, access) },
  { needs: "log", make: ({ lean, access }) => LeanAskLog.log(lean, access) },
  { make: listed(LeanAskDocs.docs) },
  { make: listed(LeanAskCode.code) },
  { make: ({ lean, access }) => LeanAskFile.file(lean, access) },
]
