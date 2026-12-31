export * as LeanPlugin from "./lean.js"

import { ToolFailure } from "@vaxon/ai/effect"
import type { Lean as Contract } from "@vaxon/lean/lean"
import { define, type Context } from "@vaxon/plugin/effect/plugin"
import { Effect } from "effect"
import { FileMutation } from "../file-mutation.js"
import { FileWrite } from "../file-write.js"
import { LeanGit } from "../lean-git.js"
import { Lean } from "../lean.js"
import { Location } from "../location.js"
import { fileDiff } from "../tool/plugin/file-diff.js"
import { toolFailure } from "../tool/runtime.js"
import { UsageLimits } from "../usage-limits.js"
import { ClaudeQueryOptions } from "./provider/claude-agent/claude/query-options.js"

const stage = (id: string, name: "first" | "last") =>
  define({
    id,
    effect: Effect.fn(function* (ctx) {
      const lean = yield* Lean.Service
      // Before the features start, so that git waits for the key removal instead of running with the keys.
      if (name === "first") yield* LeanGit.add(lean, (yield* Location.Service).project)
      yield* lean.run(name, ctx, yield* host(ctx))
    }),
  })

/** Features that must be there before MCP servers and terminals start. */
export const First = stage("vaxon.lean.first", "first")
/** All other features, after the built-in tools and agents. */
export const Last = stage("vaxon.lean", "last")

// [SOT:seam:host] what the engine lends to the features beyond the plugin interface
export const host = Effect.fnUntraced(function* (ctx?: Context) {
  const usage = yield* UsageLimits.Service
  const mutation = yield* FileMutation.Service
  const fileWrite = yield* FileWrite.Service

  // [lean] the providers signed in without a key whose models have no price: the sign-in pays for them
  const signIns = Effect.fnUntraced(function* () {
    if (!ctx) return []
    const available = (yield* ctx.model.list().pipe(Effect.orDie)).data
    const priced = new Set(available.filter((model) => model.cost.length).map((model) => model.providerID))
    const unpriced = new Set(available.map((model) => model.providerID).filter((id) => !priced.has(id)))
    const signedIn = yield* Effect.filter([...unpriced], (providerID) =>
      Effect.gen(function* () {
        const provider = (yield* ctx.provider.get({ providerID }).pipe(Effect.orDie)).data
        const connection = yield* ctx.integration.connection.active(provider.integrationID ?? providerID)
        if (connection?.type !== "credential" || connection.method === "key") return false
        if (connection.method === "oauth") return true
        // Another program's sign-in shows no price behind a gateway or with a key of its own, which both cost money.
        const env = { ...process.env, ...ClaudeQueryOptions.connectionEnv(provider) }
        return !env.ANTHROPIC_BASE_URL && !env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN
      }),
    )
    return signedIn.map((providerID) => ({ providerID, window: "rolling" as const, used: 0, signIn: true as const }))
  })

  const allowances = Effect.fn("LeanPlugin.allowances")(function* () {
    const read = yield* usage.get().pipe(Effect.orElseSucceed(() => undefined))
    const go = read?.go
    const windows = (go ? (["rolling", "weekly", "monthly"] as const) : []).map((window) => ({
      providerID: "opencode-go",
      window,
      used: go![window].limited ? 1 : go![window].percent / 100,
      resetsAt: go![window].resetsAt,
    }))
    // [lean] without a usage to read, such as with only a Go key, Go is still a subscription
    const unread =
      read || !ctx
        ? []
        : (yield* ctx.model.list().pipe(Effect.orDie)).data.some((model) => model.providerID === "opencode-go")
          ? [{ providerID: "opencode-go", window: "rolling" as const, used: 0 }]
          : []
    return [...windows, ...unread, ...(yield* signIns())]
  })

  const changeFiles: Contract.Host["changeFiles"] = (paths, context, apply) =>
    Effect.gen(function* () {
      const files = yield* Effect.forEach([...new Set(paths)], (path) =>
        Effect.gen(function* () {
          const target = yield* fileWrite.target(path, context)
          const current = yield* FileMutation.readEditableText(target.environment.files, target.absolute)
          const realpath = target.environment.files.realpath
          const real = realpath ? yield* realpath(target.absolute) : target.absolute
          const key = `${target.environment.id}:${process.platform === "win32" ? real.toLowerCase() : real}`
          return { path, target, before: current.text, key }
        }).pipe(Effect.mapError(toolFailure(`Unable to read ${path}`))),
      )
      const seen = new Map<string, string>()
      for (const file of files) {
        const first = seen.get(file.key)
        if (first !== undefined)
          return yield* new ToolFailure({
            message: `Name each file in one way only: ${first} and ${file.path} are the same file`,
          })
        seen.set(file.key, file.path)
      }
      // Every opened file, changed or not: what the answer says about its text needs the permission to edit it.
      const authorize = (preview?: Parameters<typeof fileWrite.authorize>[2]) =>
        fileWrite
          .authorize(
            files.map((file) => file.target),
            context,
            preview,
          )
          .pipe(Effect.mapError(toolFailure("The change was not approved")))
      const texts = yield* apply(new Map(files.map((file) => [file.path, file.before]))).pipe(
        Effect.tapError(() => authorize()),
      )
      const unknown = [...texts.keys()].find((path) => !files.some((file) => file.path === path))
      if (unknown !== undefined) return yield* new ToolFailure({ message: `${unknown} was not opened for this change` })
      const changed = files.flatMap((file) => {
        const after = texts.get(file.path)
        return after === undefined || after === file.before ? [] : [{ ...file, after }]
      })
      if (!changed.length) {
        yield* authorize()
        return []
      }
      const diffs = changed.map((file) => fileDiff(file.target.resource, file.before, file.after))
      yield* authorize({
        filepath: changed.map((file) => file.target.resource).join(", "),
        diff: diffs.map((diff) => diff.patch).join("\n"),
        files: diffs,
      })
      const done: typeof changed = []
      const failed: string[] = []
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
            (file) =>
              mutation
                .writeTextPreservingBom({ target: file.target, content: file.before })
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.sync(() => void failed.push(file.path)).pipe(
                      Effect.andThen(Effect.logError("failed to restore files", { cause })),
                    ),
                  ),
                ),
            {
              discard: true,
            },
          ),
        ),
        Effect.mapError((error) => {
          if (failed.length)
            return new ToolFailure({
              message: `Unable to write the change; these files could not be restored: ${failed.join(", ")}`,
              error,
            })
          return toolFailure("Unable to write the change; no file was changed")(error)
        }),
      )
    }).pipe(
      mutation.withLock(paths),
      Effect.catchTag("Environment.Failed", (error) => Effect.fail(toolFailure("Unable to lock the files")(error))),
    )

  return { allowances, changeFiles } satisfies Contract.Host
})
