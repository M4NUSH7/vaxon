import { appendFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { LeanFeatures } from "../../../src/features"
import type { Register } from "../../../src/lean"
import { INERT } from "../../../src/services"

/**
 * Takes the place of the edits feature: every message asks the decision chain one question and leaves the answer and
 * the log lines in the project. It is loaded into the server before it starts.
 */
const register: Register = Effect.fnUntraced(function* (lean) {
  const file = (name: string) => path.join(lean.folders.project, name)
  yield* lean.provide("log", {
    ...INERT.log,
    write: (entry) =>
      Effect.promise(() => appendFile(file("lines.jsonl"), `${JSON.stringify(entry)}\n`)).pipe(
        Effect.as(entry.id ?? ""),
      ),
  })
  yield* lean.ctx.session
    .hook("prompt", (event) =>
      Effect.gen(function* () {
        const decided = yield* lean.services.decisions.ask({
          point: "route",
          session: event.sessionID,
          agent: "build",
          question: "Which model will pass the checks?",
          questionSet: "probe-1",
          input: { task: `rotate sk-made-up-key-for-tests-${"0".repeat(10)}` },
          questions: [
            { value: "test/cheap", text: "test/cheap will pass the checks." },
            { value: "test/strong", text: "test/strong will pass the checks." },
          ],
          rule: { name: "highest", choose: (weights) => [...weights].toSorted((a, b) => b[1] - a[1])[0]![0] },
        })
        const answer = decided ? { ...decided, weights: Object.fromEntries(decided.weights) } : null
        yield* Effect.promise(() => writeFile(file("asked.json"), JSON.stringify(answer)))
      }),
    )
    .pipe(Effect.orDie)
})

const place = LeanFeatures.ALL.findIndex((feature) => feature.folder === "edits")
if (place < 0) throw new Error("There is no feature whose place the probe can take")
Object.assign(LeanFeatures.ALL[place]!, { register })
