export * as LeanPlugin from "./lean.js"

import { ToolFailure } from "@vaxon/ai/effect"
import type { Lean as Contract } from "@vaxon/lean/lean"
import { define } from "@vaxon/plugin/effect/plugin"
import { Effect } from "effect"
import { FileMutation } from "../file-mutation.js"
import { FileWrite } from "../file-write.js"
import { Lean } from "../lean.js"
import { fileDiff } from "../tool/plugin/file-diff.js"
import { toolFailure } from "../tool/runtime.js"
import { UsageLimits } from "../usage-limits.js"

const stage = (id: string, name: "first" | "last") =>
  define({
    id,
    effect: Effect.fn(function* (ctx) {
      const lean = yield* Lean.Service
      yield* lean.run(name, ctx, yield* host())
    }),
  })

/** Features that must be there before MCP servers and terminals start. */
export const First = stage("vaxon.lean.first", "first")
/** All other features, after the built-in tools and agents. */
export const Last = stage("vaxon.lean", "last")

// [SOT:seam:host] what the engine lends to the features beyond the plugin interface
export const host = Effect.fnUntraced(function* () {
  const usage = yield* UsageLimits.Service
  const mutation = yield* FileMutation.Service
  const fileWrite = yield* FileWrite.Service

  const allowances = Effect.fn("LeanPlugin.allowances")(function* () {
    const go = (yield* usage.get().pipe(Effect.orElseSucceed(() => undefined)))?.go
    if (!go) return []
    return (["rolling", "weekly", "monthly"] as const).map((window) => ({
      providerID: "opencode-go",
      window,
      used: go[window].limited ? 1 : go[window].percent / 100,
      resetsAt: go[window].resetsAt,
    }))
  })

  const changeFiles: Contract.Host["changeFiles"] = (paths, context, apply) =>
    Effect.gen(function* () {
      const files = yield* Effect.forEach([...new Set(paths)], (path) =>
        Effect.gen(function* () {
          const target = yield* fileWrite.target(path, context)
          const current = yield* FileMutation.readEditableText(target.environment.files, target.absolute)
          return { path, target, before: current.text }
        }).pipe(Effect.mapError(toolFailure(`Unable to read ${path}`))),
      )
      const texts = yield* apply(new Map(files.map((file) => [file.path, file.before])))
      const unknown = [...texts.keys()].find((path) => !files.some((file) => file.path === path))
      if (unknown !== undefined) return yield* new ToolFailure({ message: `${unknown} was not opened for this change` })
      const changed = files.flatMap((file) => {
        const after = texts.get(file.path)
        return after === undefined || after === file.before ? [] : [{ ...file, after }]
      })
      if (!changed.length) return []
      const diffs = changed.map((file) => fileDiff(file.target.resource, file.before, file.after))
      yield* fileWrite
        .authorize(
          changed.map((file) => file.target),
          context,
          {
            filepath: changed.map((file) => file.target.resource).join(", "),
            diff: diffs.map((diff) => diff.patch).join("\n"),
            files: diffs,
          },
        )
        .pipe(Effect.mapError(toolFailure("The change was not approved")))
      const done: typeof changed = []
      return yield* Effect.forEach(changed, (file) =>
        Effect.gen(function* () {
          done.push(file)
          const written = yield* fileWrite.commit(file.target, file.after)
          const diff = fileDiff(file.target.resource, file.before, written.formatted ?? file.after)
          return { path: file.path, patch: diff.patch, additions: diff.additions, deletions: diff.deletions }
        }),
      ).pipe(
        // All files or none: what was written before the failure gets its old text back.
        Effect.onError(() =>
          Effect.forEach(
            done,
            (file) => mutation.writeTextPreservingBom({ target: file.target, content: file.before }),
            {
              discard: true,
            },
          ).pipe(Effect.catchCause((cause) => Effect.logError("failed to restore files", { cause }))),
        ),
        Effect.mapError(toolFailure("Unable to write the change; no file was changed")),
      )
    }).pipe(
      mutation.withLock(paths),
      Effect.catchTag("Environment.Failed", (error) => Effect.fail(toolFailure("Unable to lock the files")(error))),
    )

  return { allowances, changeFiles } satisfies Contract.Host
})
