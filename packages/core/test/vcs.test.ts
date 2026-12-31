import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { AppProcess } from "@vaxon/util/process"
import { FSUtil } from "@vaxon/util/fs-util"
import { Global } from "@vaxon/util/global"
import { Git } from "@vaxon/core/git"
import { Bus } from "@vaxon/core/bus"
import { Config } from "@vaxon/core/config"
import { Environment, makeFiles, makeMemoryDriver } from "@vaxon/core/environment/index"
import { Lean } from "@vaxon/core/lean"
import { LeanGit } from "@vaxon/core/lean-git"
import { Location } from "@vaxon/core/location"
import { Workspace } from "@vaxon/schema/workspace"
import { AbsolutePath } from "@vaxon/core/schema"
import { State } from "@vaxon/core/state"
import { Vcs } from "@vaxon/core/vcs"
import { VcsGitPlugin } from "@vaxon/core/plugin/vcs/git"
import type { VcsDefinition, VcsDiffInput } from "@vaxon/plugin/effect/vcs"
import { FileSystem } from "@vaxon/schema/filesystem"
import { VcsEvent } from "@vaxon/schema/vcs-event"
import { git, initGit } from "./fixture/git"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it, testEffect } from "./lib/effect"
import { host } from "./plugin/host"

const Done = Bus.ephemeral({ type: "test.vcs.done", schema: {} })
const here = Location.node.replace(
  Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(import.meta.dir) }))),
)
const synthetic = testEffect(LayerNode.compile(LayerNode.group([Vcs.node, Bus.node]), { replacements: [here] }))

/**
 * How a folder stands with the user: a question is `open`, was `answered`, also only for the `programs` of now, or was
 * `never` asked; `off` and `stock` ask nobody.
 */
type Yes = "open" | "answered" | "programs" | "never" | "off" | "stock"
const trusting = (
  directory: string,
  yes: Yes,
  data = path.join(directory, "..", `${path.basename(directory)}-data`),
) => {
  return [
    Global.node.replace(Global.layerWith({ data })),
    Lean.node.replace(
      Layer.succeed(Lean.Service, { settings: () => ({ trust: { enabled: yes !== "off" } }) } as never),
    ),
    Config.node.replace(
      Layer.effect(
        Config.Service,
        Effect.gen(function* () {
          const config = yield* Config.Service
          if (yes === "stock") return config
          yield* Effect.addFinalizer(() => Effect.promise(() => fs.rm(data, { recursive: true, force: true })))
          yield* Effect.promise(async () => {
            await fs.mkdir(data, { recursive: true })
            if (yes !== "answered" && yes !== "programs") return
            const hash = yes === "answered" ? "a" : LeanGit.programsHash(LeanGit.programs(directory).lines)
            await fs.writeFile(path.join(data, "trust.json"), JSON.stringify({ [await fs.realpath(directory)]: [hash] }))
          })
          const question = Effect.succeed(yes === "open" ? ({ hash: "b" } as never) : undefined)
          return { ...config, trust: { question } as never }
        }),
      ).pipe(Layer.provide(Config.testLayer())),
    ),
  ]
}

const provide = (directory: string, input: { git?: boolean; worktree?: string; yes?: Yes } = {}) =>
  Effect.provide(
    LayerNode.compile(
      LayerNode.group([
        Vcs.node,
        Bus.node,
        Config.node,
        Environment.node,
        Global.node,
        Lean.node,
        Location.node,
        AppProcess.node,
        FSUtil.node,
        Git.node,
      ]),
      {
        replacements: [
          ...trusting(input.worktree ?? directory, input.yes ?? "stock"),
          Location.node.replace(
            Layer.succeed(
              Location.Service,
              Location.Service.of(
                location(
                  { directory: AbsolutePath.make(directory) },
                  {
                    projectDirectory: input.worktree ? AbsolutePath.make(input.worktree) : undefined,
                    ...(input.git
                      ? {
                          vcs: {
                            type: "git",
                            store: AbsolutePath.make(path.join(input.worktree ?? directory, ".git")),
                          },
                        }
                      : {}),
                  },
                ),
              ),
            ),
          ),
        ],
      },
    ),
  )

const withTmp = <A, E, R>(f: (directory: string) => Effect.Effect<A, E, R>) =>
  tmpdirScoped().pipe(Effect.flatMap((tmp) => f(tmp.path)))

const withGit = <A, E, R>(
  f: (directory: string) => Effect.Effect<A, E, R>,
  input: { scope?: string; yes?: Yes; prepare?: (directory: string) => Promise<void> } = {},
) =>
  withTmp((directory) =>
    Effect.promise(async () => {
      await initGit(directory, "-b", "main")
      if (input.scope) await fs.mkdir(path.join(directory, input.scope), { recursive: true })
      await input.prepare?.(directory)
    }).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const vcs = yield* Vcs.Service
          const context = host()
          yield* VcsGitPlugin.Plugin.effect({
            ...context,
            vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
          })
          return yield* f(directory)
        }).pipe(provide(path.join(directory, input.scope ?? "."), { git: true, worktree: directory, yes: input.yes })),
      ),
    ),
  )

async function commitAll(directory: string, message: string) {
  await $`git add -A`.cwd(directory).quiet()
  await $`git commit -m ${message}`.cwd(directory).quiet()
}

const provider = (input: Partial<VcsDefinition> = {}) =>
  ({
    id: "custom",
    name: "Custom VCS",
    info: () => Effect.succeed({ branch: { current: "feature", default: "main" } }),
    branches: () => Effect.succeed(["feature", "main"]),
    status: () => Effect.succeed([{ file: "file.txt", additions: 1, deletions: 0, status: "added" }]),
    diff: () => Effect.succeed([{ file: "file.txt", patch: "+hello", additions: 1, deletions: 0, status: "added" }]),
    ...input,
  }) satisfies VcsDefinition

describe.concurrent("Vcs", () => {
  it.live("routes initialization through the requested provider before a repository exists", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        const calls: string[] = []
        yield* vcs.transform((editor) => {
          editor.add(provider({ id: "read-only" }))
          editor.add(
            provider({
              id: "custom",
              init: (input) => Effect.sync(() => void calls.push(input.worktree)),
            }),
          )
        })
        expect(yield* vcs.initialize("missing").pipe(Effect.flip)).toMatchObject({ kind: "unknown" })
        expect(yield* vcs.initialize("read-only").pipe(Effect.flip)).toMatchObject({ kind: "unsupported" })
        expect(calls).toEqual([])
        yield* vcs.initialize("custom")
        expect(calls).toEqual([directory])
      }).pipe(provide(directory)),
    ),
  )

  it.live("returns empty results outside version control", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        expect(yield* vcs.info()).toEqual({ branch: {} })
        expect(yield* vcs.branches()).toEqual([])
        expect(yield* vcs.base()).toBeNull()
        expect(yield* vcs.status()).toEqual([])
        expect(yield* vcs.diff("working")).toEqual([])
        expect(yield* vcs.diff("branch")).toEqual([])
      }).pipe(provide(directory)),
    ),
  )

  it.live("serves scoped providers and restores the fallback after disposal", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        const registration = yield* vcs.transform((editor) => {
          editor.add(provider())
          editor.default.set("custom")
        })

        expect(yield* vcs.info()).toEqual({ provider: "custom", branch: { current: "feature", default: "main" } })
        expect(yield* vcs.base()).toBeNull()
        expect(yield* vcs.branches()).toEqual(["feature", "main"])
        expect(yield* vcs.status()).toEqual([{ file: "file.txt", additions: 1, deletions: 0, status: "added" }])
        expect(yield* vcs.diff("working")).toEqual([
          { file: "file.txt", patch: "+hello", additions: 1, deletions: 0, status: "added" },
        ])

        yield* registration.dispose
        expect(yield* vcs.info()).toEqual({ branch: {} })
        expect(yield* vcs.status()).toEqual([])
      }).pipe(provide(directory)),
    ),
  )

  it.live("automatically selects a provider matching the resolved repository", () =>
    withGit(() =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        const registration = yield* vcs.transform((editor) => editor.add(provider({ id: "git" })))
        expect(yield* vcs.info()).toEqual({ provider: "git", branch: { current: "feature", default: "main" } })

        yield* registration.dispose
        expect(yield* vcs.info()).toEqual({ provider: "git", branch: { current: "main", default: undefined } })
      }),
    ),
  )

  synthetic.effect("reads batched providers without refreshing intermediate selections", () =>
    Effect.gen(function* () {
      const vcs = yield* Vcs.Service
      const reads: string[] = []
      yield* State.batch(
        Effect.gen(function* () {
          yield* vcs.transform((editor) => {
            editor.add(
              provider({
                info: () =>
                  Effect.sync(() => {
                    reads.push("intermediate")
                    return { branch: { current: "intermediate" } }
                  }),
              }),
            )
            editor.default.set("custom")
          })
          expect((yield* vcs.status())[0]?.file).toBe("file.txt")
          expect(yield* vcs.info()).toEqual({ branch: {} })
          yield* vcs.transform((editor) =>
            editor.add(
              provider({
                info: () =>
                  Effect.sync(() => {
                    reads.push("final")
                    return { branch: { current: "final" } }
                  }),
              }),
            ),
          )
        }),
      )
      expect(reads).toEqual(["final"])
      expect(yield* vcs.info()).toEqual({ provider: "custom", branch: { current: "final" } })
    }),
  )

  it.live("passes location scope and bounded diff options to providers", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const observed: VcsDiffInput[] = []
        const vcs = yield* Vcs.Service
        yield* vcs.transform((editor) => {
          editor.add(
            provider({
              diff: (input) =>
                Effect.sync(() => {
                  observed.push(input)
                  return [{ file: "file.txt", patch: "+hello", additions: 1, deletions: 0, status: "added" }]
                }),
            }),
          )
          editor.default.set("custom")
        })

        yield* vcs.diff("committed", { context: 3, base: "release" })
        expect(observed).toEqual([
          {
            directory,
            worktree: directory,
            canonical: directory,
            mode: "committed",
            base: "release",
            context: 3,
            maxOutputBytes: 10_000_000,
          },
        ])
      }).pipe(provide(directory)),
    ),
  )

  it.live("validates provider results and bounds oversized patches", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        yield* vcs.transform((editor) => {
          editor.add(
            provider({
              status: () => Effect.succeed([{ file: "file.txt", additions: -1, deletions: 0, status: "added" }]),
              diff: () =>
                Effect.succeed([
                  { file: "file.txt", patch: "x".repeat(10_000_001), additions: 1, deletions: 0, status: "added" },
                ]),
            }),
          )
          editor.default.set("custom")
        })

        expect(yield* vcs.status()).toEqual([])
        const rows = yield* vcs.diff("working")
        expect(rows).toHaveLength(1)
        expect(Buffer.byteLength(rows[0].patch)).toBeLessThan(1000)
        expect(rows[0].additions).toBe(1)
      }).pipe(provide(directory)),
    ),
  )

  it.live("preserves provider interruption", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        let interrupt = false
        yield* vcs.transform((editor) => {
          editor.add(
            provider({
              info: () => (interrupt ? Effect.interrupt : Effect.succeed({ branch: { current: "feature" } })),
              status: () => Effect.never,
              diff: () => Effect.never,
              base: () => Effect.never,
            }),
          )
          editor.default.set("custom")
        })

        const fiber = yield* Effect.forkChild(vcs.status())
        yield* Fiber.interrupt(fiber)
        const exit = yield* Fiber.await(fiber)
        expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBeTrue()
        const diff = yield* Effect.forkChild(vcs.diff("committed"))
        yield* Fiber.interrupt(diff)
        const interrupted = yield* Fiber.await(diff)
        expect(Exit.isFailure(interrupted) && Cause.hasInterrupts(interrupted.cause)).toBeTrue()
        const base = yield* Effect.forkChild(vcs.base())
        yield* Fiber.interrupt(base)
        const cancelled = yield* Fiber.await(base)
        expect(Exit.isFailure(cancelled) && Cause.hasInterrupts(cancelled.cause)).toBeTrue()

        interrupt = true
        const refreshed = yield* vcs.reload().pipe(Effect.exit)
        expect(Exit.isFailure(refreshed) && Cause.hasInterruptsOnly(refreshed.cause)).toBeTrue()
      }).pipe(provide(directory)),
    ),
  )

  it.effect("stops in-flight and queued VCS reloads when its layer closes", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const root = yield* Scope.make()
      yield* Effect.addFinalizer(() =>
        Deferred.succeed(release, undefined).pipe(Effect.andThen(State.shutdown(Scope.close(root, Exit.void)))),
      )
      const context = yield* Layer.buildWithScope(
        LayerNode.compile(Vcs.node, { replacements: [Bus.node.replace(Layer.succeed(Bus.Service, bus)), here] }),
        root,
      )
      const vcs = Context.get(context, Vcs.Service)
      const reads: string[] = []
      const observed: (string | undefined)[] = []
      yield* Effect.acquireRelease(
        bus.listen((event) =>
          Effect.sync(() => {
            if (event.type !== VcsEvent.BranchUpdated.type) return
            observed.push(Schema.decodeUnknownSync(VcsEvent.BranchUpdated.data)(event.data).branch)
          }),
        ),
        (unsubscribe) => unsubscribe,
      )
      let branch = "initial"
      let block = false
      yield* vcs
        .transform((editor) => {
          editor.add(
            provider({
              info: () =>
                Effect.gen(function* () {
                  const value = branch
                  reads.push(value)
                  if (block) {
                    block = false
                    yield* Deferred.succeed(entered, undefined)
                    yield* Deferred.await(release)
                  }
                  return { branch: { current: value } }
                }),
            }),
          )
          editor.default.set("custom")
        })
        .pipe(Scope.provide(root))
      observed.length = 0

      block = true
      const first = yield* vcs.reload().pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(entered)
      branch = "late"
      const second = yield* vcs.reload().pipe(Effect.forkChild({ startImmediately: true }))
      expect(reads).toEqual(["initial", "initial"])
      expect(first.pollUnsafe()).toBeUndefined()
      expect(second.pollUnsafe()).toBeUndefined()
      const snapshot = yield* vcs.info()

      const shutdown = yield* State.shutdown(Scope.close(root, Exit.void)).pipe(
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust("1 millis")
      expect(shutdown.pollUnsafe()).toBeDefined()
      expect(first.pollUnsafe()).toBeDefined()
      expect(second.pollUnsafe()).toBeDefined()
      expect(yield* Deferred.isDone(release)).toBe(false)
      yield* Fiber.join(shutdown)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      expect(reads).toEqual(["initial", "initial"])
      expect(observed).toEqual([])
      expect(yield* vcs.info()).toBe(snapshot)
    }).pipe(Effect.provide(LayerNode.compile(Bus.node))),
  )

  it.live("keeps watching HEAD changes after a transform replay failure", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        const bus = yield* Bus.Service
        const replayed = yield* Deferred.make<void>()
        const faulty = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(faulty, Exit.void))
        let branch = "initial"
        yield* vcs.transform((editor) =>
          editor.add(provider({ id: "git", info: () => Effect.sync(() => ({ branch: { current: branch } })) })),
        )
        const failure = new Error("fixture replay failed")
        let replays = 0
        const failed = yield* vcs
          .transform(() => {
            if (++replays === 2) Deferred.doneUnsafe(replayed, Exit.void)
            throw failure
          })
          .pipe(Scope.provide(faulty), Effect.exit)
        expect(Exit.isFailure(failed) && Cause.squash(failed.cause)).toBe(failure)

        yield* bus.publish(FileSystem.Event.Changed, { file: path.join(directory, ".git", "HEAD"), event: "change" })
        yield* Deferred.await(replayed).pipe(Effect.timeout("1 second"))
        yield* Effect.yieldNow
        const status = yield* vcs.status().pipe(Effect.exit)
        expect(Exit.isFailure(status) && Cause.squash(status.cause)).toBe(failure)
        expect((yield* vcs.info()).branch.current).toBe("initial")

        branch = "recovered"
        yield* Scope.close(faulty, Exit.void)
        expect((yield* vcs.info()).branch.current).toBe("recovered")
        const updated = yield* bus
          .subscribe(VcsEvent.BranchUpdated)
          .pipe(Stream.runHead, Effect.timeout("1 second"), Effect.forkScoped({ startImmediately: true }))
        branch = "after-recovery"
        yield* bus.publish(FileSystem.Event.Changed, { file: path.join(directory, ".git", "HEAD"), event: "change" })
        expect(Option.getOrUndefined(yield* Fiber.join(updated))).toMatchObject({ data: { branch: "after-recovery" } })
        expect((yield* vcs.info()).branch.current).toBe("after-recovery")
      }),
    ),
  )

  it.live("serializes filesystem and config refreshes while reading the latest desired provider", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        const bus = yield* Bus.Service
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const accepted = yield* Deferred.make<void>()
        const reads: string[] = []
        yield* vcs.transform((editor) =>
          editor.add(
            provider({
              id: "git",
              info: () =>
                Effect.gen(function* () {
                  reads.push(reads.length === 0 ? "initial" : "filesystem")
                  if (reads.length === 1) return { branch: { current: "initial" } }
                  yield* Deferred.succeed(started, undefined)
                  yield* Deferred.await(release)
                  return { branch: { current: "filesystem" } }
                }),
            }),
          ),
        )
        const updates = yield* bus
          .subscribe(VcsEvent.BranchUpdated)
          .pipe(Stream.take(2), Stream.runLast, Effect.forkScoped({ startImmediately: true }))

        yield* Effect.gen(function* () {
          yield* bus.publish(FileSystem.Event.Changed, { file: path.join(directory, ".git", "HEAD"), event: "change" })
          yield* Deferred.await(started)
          const configured = yield* State.batch(
            Effect.gen(function* () {
              yield* vcs.transform((editor) =>
                editor.add(
                  provider({
                    id: "git",
                    info: () =>
                      Effect.sync(() => {
                        reads.push("config")
                        return { branch: { current: "config" } }
                      }),
                    status: () => Effect.succeed([{ file: "config.txt", additions: 1, deletions: 0, status: "added" }]),
                  }),
                ),
              )
              expect((yield* vcs.status())[0]?.file).toBe("config.txt")
              expect(yield* vcs.info()).toEqual({ provider: "git", branch: { current: "initial" } })
              yield* Deferred.succeed(accepted, undefined)
            }),
          ).pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(accepted)
          expect(reads).toEqual(["initial", "filesystem"])

          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(configured)
          expect(Option.getOrUndefined(yield* Fiber.join(updates))?.data.branch).toBe("config")
          expect(yield* vcs.info()).toEqual({ provider: "git", branch: { current: "config" } })
          expect(reads).toEqual(["initial", "filesystem", "config"])
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
      }),
    ),
  )

  synthetic.effect("keeps branch streams current when listeners change the selected provider", () =>
    Effect.gen(function* () {
      const vcs = yield* Vcs.Service
      const bus = yield* Bus.Service
      const scope = yield* Effect.scope
      const updates = yield* bus.subscribe([VcsEvent.BranchUpdated, Done]).pipe(
        Stream.takeUntil((event) => event.type === Done.type),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      )
      const unsubscribe = yield* bus.listen((event) => {
        if (
          event.type !== VcsEvent.BranchUpdated.type ||
          Schema.decodeUnknownSync(VcsEvent.BranchUpdated.data)(event.data).branch !== "feature"
        )
          return Effect.void
        return vcs
          .transform((editor) =>
            editor.add(provider({ info: () => Effect.succeed({ branch: { current: "listener" } }) })),
          )
          .pipe(Scope.provide(scope), Effect.asVoid)
      })
      yield* Effect.gen(function* () {
        yield* vcs.transform((editor) => {
          editor.add(provider())
          editor.default.set("custom")
        })
        yield* bus.publish(Done, {})
        const events = (yield* Fiber.join(updates)).filter((event) => event.type === VcsEvent.BranchUpdated.type)
        expect(yield* vcs.info()).toEqual({ provider: "custom", branch: { current: "listener" } })
        expect(events.length).toBeGreaterThanOrEqual(2)
        expect(events.at(-1)?.data.branch).toBe((yield* vcs.info()).branch.current)
      }).pipe(Effect.ensuring(unsubscribe))
    }),
  )

  it.live("lists local branches by recent activity", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "one\n")
          await commitAll(directory, "initial")
          await $`git checkout -b z-recent`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "file.txt"), "two\n")
          await $`git add -A`.cwd(directory).quiet()
          await $`git commit -m recent`
            .cwd(directory)
            .env({
              ...process.env,
              GIT_AUTHOR_DATE: "2030-01-01T00:00:00Z",
              GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z",
            })
            .quiet()
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.branches()).toEqual(["z-recent", "main"])
        expect(yield* vcs.branches({ limit: 1 })).toEqual(["z-recent"])
        expect(yield* vcs.branches({ search: "MAIN", limit: 1 })).toEqual(["main"])
        expect(yield* vcs.branches({ search: "*" })).toEqual([])
      }),
    ),
  )

  it.live("lists remote branches without remote HEAD symrefs", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "one\n")
          await commitAll(directory, "initial")
          await $`git tag main`.cwd(directory).quiet()
          await $`git remote add origin ${directory}`.cwd(directory).quiet()
          await $`git remote add fork ${directory}`.cwd(directory).quiet()
          await $`git fetch --quiet origin`.cwd(directory).quiet()
          await $`git fetch --quiet fork`.cwd(directory).quiet()
          await $`git remote set-head origin main`.cwd(directory).quiet()
          await $`git remote set-head fork main`.cwd(directory).quiet()
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.branches()).toEqual(["main", "fork/main", "origin/main"])
        expect(yield* vcs.branches({ limit: 2 })).toEqual(["main", "fork/main"])
        expect(yield* vcs.branches({ search: "origin" })).toEqual(["origin/main"])
        expect(yield* vcs.branches({ search: "MAIN", limit: 2 })).toEqual(["main", "fork/main"])
      }),
    ),
  )

  it.live("lists real branches ending in /HEAD while excluding symbolic refs", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await git(directory, "commit", "--allow-empty", "-m", "initial")
          await git(directory, "branch", "topic/HEAD")
          await git(directory, "update-ref", "refs/remotes/origin/main", "HEAD")
          await git(directory, "update-ref", "refs/remotes/origin/topic/HEAD", "HEAD")
          await git(directory, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.branches()).toEqual(["main", "topic/HEAD", "origin/main", "origin/topic/HEAD"])
        expect(yield* vcs.branches({ search: "topic" })).toEqual(["topic/HEAD", "origin/topic/HEAD"])
        expect(yield* vcs.branches({ search: "HEAD" })).toEqual(["topic/HEAD", "origin/topic/HEAD"])
        expect(yield* vcs.branches({ search: "HEAD", limit: 1 })).toEqual(["topic/HEAD"])
      }),
    ),
  )

  it.live("reports modified, deleted, and untracked files", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "keep.txt"), "one\ntwo\n")
          await fs.writeFile(path.join(directory, "gone.txt"), "bye\n")
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "keep.txt"), "one\nthree\n")
          await fs.rm(path.join(directory, "gone.txt"))
          await fs.writeFile(path.join(directory, "new.txt"), "hello\nworld\n")
        })
        const vcs = yield* Vcs.Service
        const status = yield* vcs.status()
        expect(status).toEqual([
          { file: "gone.txt", additions: 0, deletions: 1, status: "deleted" },
          { file: "keep.txt", additions: 1, deletions: 1, status: "modified" },
          { file: "new.txt", additions: 2, deletions: 0, status: "added" },
        ])
      }),
    ),
  )

  it.live("batches untracked files without spawning Git per file or touching the index", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const count = 40
        yield* Effect.promise(async () => {
          await initGit(directory, "-b", "main")
          await fs.writeFile(path.join(directory, "keep.txt"), "one\n")
          await fs.writeFile(path.join(directory, ".gitignore"), "*.log\n")
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "staged.txt"), "staged\n")
          await $`git add staged.txt`.cwd(directory).quiet()
          await fs.mkdir(path.join(directory, "evals/nested"), { recursive: true })
          await Promise.all(
            Array.from({ length: count }, (_, index) =>
              fs.writeFile(path.join(directory, `evals/nested/file-${index}.md`), `line ${index}\nmore\n`),
            ),
          )
          await fs.writeFile(path.join(directory, "evals/ignored.log"), "ignored\n")
        })
        const index = yield* Effect.promise(() => fs.readFile(path.join(directory, ".git/index")))
        const vcs = yield* Vcs.Service
        const processes = yield* AppProcess.Service
        let spawned = 0
        const context = host()
        yield* VcsGitPlugin.Plugin.effect({
          ...context,
          vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
        }).pipe(
          Effect.provideService(
            AppProcess.Service,
            AppProcess.Service.of({
              ...processes,
              run: (command, options) => {
                spawned++
                return processes.run(command, options)
              },
            }),
          ),
        )

        const diff = yield* vcs.diff("working")
        const status = yield* vcs.status()
        expect(spawned).toBeLessThan(count)
        expect(diff.map((row) => row.file)).toEqual(status.map((row) => row.file))
        expect(diff).toHaveLength(count + 1)
        expect(diff.some((row) => row.file.endsWith(".log"))).toBeFalse()
        expect(diff.find((row) => row.file === "staged.txt")).toMatchObject({ status: "added", additions: 1 })
        expect(diff.find((row) => row.file === "evals/nested/file-7.md")).toMatchObject({
          status: "added",
          additions: 2,
          deletions: 0,
        })
        expect(diff.find((row) => row.file === "evals/nested/file-7.md")?.patch).toContain("+line 7")
        expect(status.find((row) => row.file === "evals/nested/file-7.md")).toMatchObject({ additions: 2 })
        expect(yield* Effect.promise(() => fs.readFile(path.join(directory, ".git/index")))).toEqual(index)
      }).pipe(provide(directory, { git: true, worktree: directory })),
    ),
  )

  it.live("lists an untracked folder as one entry and its entries from inside it when asked for folders", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await initGit(directory, "-b", "main")
          await fs.writeFile(path.join(directory, "keep.txt"), "one\n")
          await fs.writeFile(path.join(directory, ".gitignore"), "artifacts/\nresearch/noisy/a-*\n")
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "keep.txt"), "two\n")
          await fs.mkdir(path.join(directory, "artifacts"))
          await fs.mkdir(path.join(directory, "research/deep"), { recursive: true })
          await fs.mkdir(path.join(directory, "research/wide"), { recursive: true })
          await fs.mkdir(path.join(directory, "research/noisy"), { recursive: true })
          await fs.writeFile(path.join(directory, "research/noisy/z-important.ts"), "keep\n")
          await fs.writeFile(path.join(directory, "research/deep/inner.md"), "inner\n")
          await Promise.all(
            Array.from({ length: 505 }, (_, index) =>
              Promise.all([
                fs.writeFile(path.join(directory, `research/wide/${String(index).padStart(3, "0")}.md`), "wide\n"),
                fs.writeFile(path.join(directory, `research/noisy/a-${index}.log`), "ignored\n"),
              ]),
            ),
          )
          await Promise.all(
            Array.from({ length: 50 }, (_, index) =>
              Promise.all([
                fs.writeFile(path.join(directory, `artifacts/${index}.txt`), "ignored\n"),
                fs.writeFile(path.join(directory, `research/${index}.md`), `line ${index}\n`),
              ]),
            ),
          )
        })
        const review = (scope: string, full = false) =>
          Effect.gen(function* () {
            const vcs = yield* Vcs.Service
            const context = host()
            yield* VcsGitPlugin.Plugin.effect({
              ...context,
              vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
            })
            return {
              diff: yield* vcs.diff("working", { untracked: "folders" }),
              all: full ? yield* vcs.diff("working") : [],
              status: full ? yield* vcs.status() : [],
            }
          }).pipe(provide(path.join(directory, scope), { git: true, worktree: directory }))

        const root = yield* review(".", true)
        expect(root.diff.map((row) => row.file)).toEqual(["keep.txt", "research/"])
        expect(root.diff[1]).toMatchObject({ status: "added", additions: 0, deletions: 0 })
        // Callers that do not ask for folders, such as the TUI and plugins, still get every file.
        expect(root.all).toHaveLength(1 + 50 + 1 + 505 + 1)
        expect(root.status).toHaveLength(1 + 50 + 1 + 505 + 1)

        const folder = yield* review("research")
        expect(folder.diff).toHaveLength(53)
        expect(folder.diff.find((row) => row.file === "research/7.md")).toMatchObject({
          status: "added",
          additions: 1,
        })
        expect(folder.diff.find((row) => row.file === "research/7.md")?.patch).toContain("+line 7")
        expect(folder.diff.filter((row) => row.file.endsWith("/")).map((row) => row.file)).toEqual([
          "research/deep/",
          "research/noisy/",
          "research/wide/",
        ])
        expect(folder.diff.some((row) => row.more)).toBeFalse()
        expect((yield* review("research/deep")).diff.map((row) => row.file)).toEqual(["research/deep/inner.md"])

        const wide = (yield* review("research/wide")).diff
        expect(wide).toHaveLength(501)
        expect(wide.at(-2)?.file).toBe("research/wide/499.md")
        expect(wide.at(-1)).toMatchObject({ file: "research/wide/", more: true })

        // 505 ignored entries sort before the one that lists.
        expect((yield* review("research/noisy")).diff.map((row) => [row.file, row.more])).toEqual([
          ["research/noisy/z-important.ts", undefined],
        ])
      }),
    ),
  )

  it.live("stops listing an untracked folder after its scan budget and says more were not checked", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await initGit(directory, "-b", "main")
          await fs.writeFile(path.join(directory, ".gitignore"), "huge/a-*\n")
          await commitAll(directory, "initial")
          await fs.mkdir(path.join(directory, "huge"))
          await Promise.all(
            Array.from({ length: 5_000 }, (_, index) =>
              fs.writeFile(path.join(directory, `huge/a-${String(index).padStart(4, "0")}.log`), ""),
            ),
          )
          await fs.writeFile(path.join(directory, "huge/z-visible.ts"), "visible\n")
        })
        const vcs = yield* Vcs.Service
        const processes = yield* AppProcess.Service
        const context = host()
        let statuses = 0
        yield* VcsGitPlugin.Plugin.effect({
          ...context,
          vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
        }).pipe(
          Effect.provideService(
            AppProcess.Service,
            AppProcess.Service.of({
              ...processes,
              run: (command, options) => {
                if ("args" in command && command.args.includes("status")) statuses++
                return processes.run(command, options)
              },
            }),
          ),
        )

        const diff = yield* vcs.diff("working", { untracked: "folders" })
        expect(diff.map((row) => [row.file, row.more])).toEqual([["huge/", true]])
        // One status for the folder, then at most ten batches of 500.
        expect(statuses).toBeGreaterThan(1)
        expect(statuses).toBeLessThanOrEqual(11)
      }).pipe(provide(path.join(directory, "huge"), { git: true, worktree: directory })),
    ),
  )

  it.live("caches branch info and publishes HEAD changes", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "one\n")
          await commitAll(directory, "initial")
        })
        const vcs = yield* Vcs.Service
        const bus = yield* Bus.Service
        expect(yield* vcs.info()).toEqual({ provider: "git", branch: { current: "main", default: undefined } })

        const updated = yield* bus
          .subscribe(VcsEvent.BranchUpdated)
          .pipe(Stream.take(1), Stream.runHead, Effect.forkScoped({ startImmediately: true }))
        yield* Effect.promise(() => $`git checkout -q -b feature`.cwd(directory).quiet())

        yield* bus.publish(FileSystem.Event.Changed, { file: path.join(directory, "HEAD"), event: "change" })
        expect(yield* vcs.info()).toEqual({ provider: "git", branch: { current: "main", default: undefined } })

        yield* bus.publish(FileSystem.Event.Changed, { file: path.join(directory, ".git", "HEAD"), event: "change" })
        expect(yield* Fiber.join(updated)).toMatchObject({
          _tag: "Some",
          value: { location: { directory }, data: { branch: "feature" } },
        })
        expect(yield* vcs.info()).toEqual({ provider: "git", branch: { current: "feature", default: "main" } })
      }),
    ),
  )

  it.live("diffs the working copy against HEAD with patches", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "keep.txt"), "one\ntwo\n")
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "keep.txt"), "one\nthree\n")
          await fs.writeFile(path.join(directory, "spaced name.txt"), "hello\n")
        })
        const vcs = yield* Vcs.Service
        const diff = yield* vcs.diff("working")
        expect(diff.map((item) => ({ file: item.file, status: item.status }))).toEqual([
          { file: "keep.txt", status: "modified" },
          { file: "spaced name.txt", status: "added" },
        ])
        expect(diff[0].patch).toContain("-two")
        expect(diff[0].patch).toContain("+three")
        expect(diff[0].additions).toBe(1)
        expect(diff[0].deletions).toBe(1)
        expect(diff[1].patch).toContain("+hello")
        expect(diff[1].additions).toBe(1)
      }),
    ),
  )

  it.live("keeps default patch path prefixes when Git config changes them", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "keep.txt"), "one\ntwo\n")
          await commitAll(directory, "initial")
          await fs.appendFile(path.join(directory, ".git", "config"), "[diff]\n\tmnemonicPrefix = true\n")
          await fs.writeFile(path.join(directory, "keep.txt"), "one\nthree\n")
          await fs.writeFile(path.join(directory, "new.txt"), "hello\n")
        })
        const vcs = yield* Vcs.Service
        const diff = yield* vcs.diff("working")
        expect(diff.map((item) => item.file)).toEqual(["keep.txt", "new.txt"])
        expect(diff[0].patch).toContain("--- a/keep.txt\n+++ b/keep.txt\n")
        expect(diff[1].patch).toContain("+++ b/new.txt\n")
        yield* Effect.promise(() =>
          fs.appendFile(path.join(directory, ".git", "config"), "[diff]\n\tmnemonicPrefix = false\n\tnoprefix = true\n"),
        )
        const plain = yield* vcs.diff("working")
        expect(plain[0].patch).toContain("--- a/keep.txt\n+++ b/keep.txt\n")
      }),
    ),
  )

  it.live("respects the repository's line-ending conversion", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        const body = Array.from({ length: 20 }, (_, index) => `line-${index}`).join("\r\n") + "\r\n"
        yield* Effect.promise(async () => {
          await fs.appendFile(path.join(directory, ".git", "config"), "[core]\n\tautocrlf = true\n")
          await fs.writeFile(path.join(directory, "file.txt"), body)
          await fs.writeFile(path.join(directory, "same.txt"), body)
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "file.txt"), body.replace("line-10", "changed"))
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.status()).toEqual([{ file: "file.txt", additions: 1, deletions: 1, status: "modified" }])
        const diff = yield* vcs.diff("working")
        expect(diff.map((item) => [item.file, item.additions, item.deletions])).toEqual([["file.txt", 1, 1]])
        expect(diff[0].patch).toContain("-line-10")
        expect(diff[0].patch).toContain("+changed")
      }),
    ),
  )

  it.live("respects the repository's symlink setting", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          // Git checks a symlink out as a plain file holding its target when the checkout cannot create symlinks.
          await fs.appendFile(path.join(directory, ".git", "config"), "[core]\n\tsymlinks = false\n")
          await fs.writeFile(path.join(directory, "link"), "target.txt")
          const hash = (await $`git hash-object -w link`.cwd(directory).text()).trim()
          await $`git update-index --add --cacheinfo 120000,${hash},link`.cwd(directory).quiet()
          await $`git commit -m initial`.cwd(directory).quiet()
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.status()).toEqual([])
        expect(yield* vcs.diff("working")).toEqual([])
      }),
    ),
  )

  it.live("respects the context option", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        const body = Array.from({ length: 20 }, (_, index) => `line-${index}`).join("\n") + "\n"
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), body)
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "file.txt"), body.replace("line-10", "changed"))
        })
        const vcs = yield* Vcs.Service
        const full = yield* vcs.diff("working")
        expect(full[0].patch).toContain("line-0")
        expect(full[0].patch).toContain("line-19")
        const tight = yield* vcs.diff("working", { context: 1 })
        expect(tight[0].patch).toContain("line-9")
        expect(tight[0].patch).not.toContain("line-0")
      }),
    ),
  )

  it.live("emits a file once when changes are far apart", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        const body = Array.from({ length: 200 }, (_, index) => `line-${index}`).join("\n") + "\n"
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), body)
          await commitAll(directory, "initial")
          await fs.writeFile(
            path.join(directory, "file.txt"),
            body.replace("line-20\n", "changed-20\n").replace("line-180\n", "changed-180\n"),
          )
        })
        const vcs = yield* Vcs.Service
        const diff = yield* vcs.diff("working")
        expect(diff[0].patch.match(/^@@ /gm)).toHaveLength(1)
        expect(diff[0]).toMatchObject({ additions: 2, deletions: 2 })
      }),
    ),
  )

  it.live("diffs before the first commit", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "new.txt"), "hello\n")
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.status()).toEqual([{ file: "new.txt", additions: 1, deletions: 0, status: "added" }])
        const diff = yield* vcs.diff("working")
        expect(diff).toHaveLength(1)
        expect(diff[0].patch).toContain("+hello")
        expect(yield* vcs.base()).toBeNull()
        expect(yield* vcs.diff("branch")).toEqual(diff)
        expect(yield* vcs.diff("committed")).toEqual([])
      }),
    ),
  )

  it.live("separates committed, combined, and staged/unstaged/untracked working changes", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git checkout -b feature main`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "file.txt"), "committed\n")
          await commitAll(directory, "feature")
          await fs.writeFile(path.join(directory, "staged.txt"), "staged\n")
          await $`git add staged.txt`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "file.txt"), "unstaged\n")
          await fs.writeFile(path.join(directory, "untracked.txt"), "untracked\n")
        })
        const vcs = yield* Vcs.Service
        const committed = yield* vcs.diff("committed")
        expect(committed.map((row) => row.file)).toEqual(["file.txt"])
        expect(committed[0].patch).toContain("-base\n+committed")
        expect(committed[0]).toMatchObject({ additions: 1, deletions: 1 })
        const combined = yield* vcs.diff("branch")
        expect(combined.map((row) => row.file)).toEqual(["file.txt", "staged.txt", "untracked.txt"])
        expect(combined[0].patch).toContain("-base\n+unstaged")
        const working = yield* vcs.diff("working")
        expect(working.map((row) => row.file)).toEqual(["file.txt", "staged.txt", "untracked.txt"])
        expect(working[0].patch).toContain("-committed\n+unstaged")
      }),
    ),
  )

  it.live("keeps a locally undone commit visible only in committed and working modes", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git checkout -b feature main`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "file.txt"), "committed\n")
          await commitAll(directory, "feature")
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.diff("branch")).toEqual([])
        expect((yield* vcs.diff("committed"))[0].patch).toContain("-base\n+committed")
        expect((yield* vcs.diff("working"))[0].patch).toContain("-committed\n+base")
      }),
    ),
  )

  it.live("shows local WIP on the default branch", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "file.txt"), "dirty\n")
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.base()).toEqual({ name: "main", ref: "refs/heads/main", source: "default" })
        expect(yield* vcs.diff("branch")).toEqual(yield* vcs.diff("working"))
        expect(yield* vcs.diff("committed")).toEqual([])
      }),
    ),
  )

  it.live("keeps unpushed default-branch commits in the resolved review", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git remote add origin ${directory}`.cwd(directory).quiet()
          await $`git update-ref refs/remotes/origin/main HEAD`.cwd(directory).quiet()
          await $`git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "file.txt"), "committed\n")
          await commitAll(directory, "unpushed")
          await fs.writeFile(path.join(directory, "file.txt"), "dirty\n")
        })
        const vcs = yield* Vcs.Service
        const base = yield* vcs.base()
        expect(base).toEqual({ name: "main", ref: "refs/remotes/origin/main", source: "default" })
        expect((yield* vcs.diff("committed", { base: base?.ref }))[0].patch).toContain("-base\n+committed")
        expect((yield* vcs.diff("branch", { base: base?.ref }))[0].patch).toContain("-base\n+dirty")
        expect((yield* vcs.diff("working"))[0].patch).toContain("-committed\n+dirty")
      }),
    ),
  )

  it.live("scopes committed diffs to nested paths and retains binary, rename, and deletion metadata", () =>
    withGit(
      (directory) =>
        Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await fs.writeFile(path.join(directory, "outside.txt"), "base\n")
            await fs.writeFile(path.join(directory, "nested/old.txt"), "rename me\n")
            await fs.writeFile(path.join(directory, "nested/gone.txt"), "delete me\n")
            await fs.writeFile(path.join(directory, "nested/image.png"), Buffer.from([137, 80, 78, 71, 0, 1]))
            await commitAll(directory, "initial")
            await $`git checkout -b feature main`.cwd(directory).quiet()
            await fs.writeFile(path.join(directory, "outside.txt"), "changed\n")
            await fs.rename(path.join(directory, "nested/old.txt"), path.join(directory, "nested/new.txt"))
            await fs.rm(path.join(directory, "nested/gone.txt"))
            await fs.writeFile(path.join(directory, "nested/image.png"), Buffer.from([137, 80, 78, 71, 0, 2]))
            await commitAll(directory, "feature")
          })
          const vcs = yield* Vcs.Service
          const committed = yield* vcs.diff("committed")
          expect(committed.map((row) => ({ file: row.file, status: row.status }))).toEqual([
            { file: "nested/gone.txt", status: "deleted" },
            { file: "nested/image.png", status: "modified" },
            { file: "nested/new.txt", status: "added" },
            { file: "nested/old.txt", status: "deleted" },
          ])
          expect(committed[0].patch).toContain("-delete me")
          expect(committed[1]).toMatchObject({ additions: 0, deletions: 0 })
          expect(committed[1].patch).toContain("Binary files")
          expect(committed[2].patch).toContain("+rename me")
          yield* Effect.promise(async () => {
            await fs.rm(path.join(directory, "nested/image.png"))
            await fs.writeFile(path.join(directory, "nested/new.txt"), "dirty\n")
            await fs.writeFile(path.join(directory, "nested/gone.txt"), "untracked resurrection\n")
            await $`git add nested/new.txt`.cwd(directory).quiet()
          })
          expect(yield* vcs.diff("committed")).toEqual(committed)
        }),
      { scope: "nested" },
    ),
  )

  it.live("uses an explicit diff base without treating upstream or Git config as a parent", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git checkout -b release`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "release.txt"), "release\n")
          await commitAll(directory, "release")
          await $`git checkout -b feature`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "feature.txt"), "feature\n")
          await commitAll(directory, "feature")
          await $`git branch --set-upstream-to=release feature`.cwd(directory).quiet()
          await $`git config branch.feature.vaxon-merge-base refs/heads/release`.cwd(directory).quiet()
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
        expect((yield* vcs.diff("committed", { base: "release" })).map((row) => row.file)).toEqual(["feature.txt"])
        expect((yield* vcs.diff("committed")).map((row) => row.file)).toEqual(["feature.txt", "release.txt"])
        expect((yield* vcs.diff("branch", { base: "release" })).map((row) => row.file)).toEqual(["feature.txt"])
        expect((yield* vcs.diff("branch")).map((row) => row.file)).toEqual(["feature.txt", "release.txt"])
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
      }),
    ),
  )

  it.live("reports missing explicit bases and missing default bases without calling them clean", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git branch -m feature`.cwd(directory).quiet()
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
        expect(yield* vcs.diff("committed").pipe(Effect.flip)).toMatchObject({ _tag: "Vcs.DiffError" })
        expect(yield* vcs.diff("branch").pipe(Effect.flip)).toMatchObject({
          _tag: "Vcs.DiffError",
          message: "No review base available",
        })
        expect(yield* vcs.diff("branch", { base: "missing" }).pipe(Effect.flip)).toMatchObject({
          _tag: "Vcs.DiffError",
        })
        expect(yield* vcs.diff("working", { base: "missing" })).toEqual([])
      }),
    ),
  )

  it.live("diffs explicit remote-only bases without borrowing another fork's branch", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git remote add origin https://github.com/team/project.git`.cwd(directory).quiet()
          await $`git remote add other https://github.com/other/project.git`.cwd(directory).quiet()
          await $`git update-ref refs/remotes/other/release HEAD`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "release.txt"), "release parent\n")
          await $`git checkout -b feature`.cwd(directory).quiet()
          await commitAll(directory, "release parent")
          await $`git update-ref refs/remotes/origin/release HEAD`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "feature.txt"), "feature\n")
          await commitAll(directory, "feature")
        })
        const vcs = yield* Vcs.Service
        expect((yield* vcs.diff("committed", { base: "refs/remotes/origin/release" })).map((row) => row.file)).toEqual([
          "feature.txt",
        ])
        expect((yield* vcs.diff("committed")).map((row) => row.file)).toEqual(["feature.txt", "release.txt"])
        expect((yield* vcs.diff("committed", { base: "refs/remotes/other/release" })).map((row) => row.file)).toEqual([
          "feature.txt",
          "release.txt",
        ])
        yield* Effect.promise(async () => {
          await $`git update-ref -d refs/remotes/origin/release`.cwd(directory).quiet()
        })
        expect(yield* vcs.diff("committed", { base: "refs/remotes/origin/release" }).pipe(Effect.flip)).toMatchObject({
          _tag: "Vcs.DiffError",
        })
        expect((yield* vcs.diff("committed", { base: "refs/remotes/other/release" })).map((row) => row.file)).toEqual([
          "feature.txt",
          "release.txt",
        ])
      }),
    ),
  )

  for (const scenario of [
    { name: "failed", base: () => Effect.fail(new Error("provider failed")) },
    {
      name: "invalid",
      base: () =>
        Effect.succeed({
          name: "release",
          ref: "refs/heads/release",
          source: "invalid" as const,
        }),
    },
  ]) {
    it.live(`reports ${scenario.name} base metadata as unavailable rather than absent`, () =>
      withTmp((directory) =>
        Effect.gen(function* () {
          const vcs = yield* Vcs.Service
          yield* vcs.transform((editor) => {
            // @ts-expect-error Invalid third-party wire metadata must be checked at runtime.
            editor.add(provider({ base: scenario.base }))
            editor.default.set("custom")
          })
          expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ _tag: "Vcs.DiffError" })
        }).pipe(provide(directory)),
      ),
    )
  }

  it.live("reports provider failures and validates optional base metadata", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        yield* vcs.transform((editor) => {
          editor.add(
            provider({
              base: () => Effect.succeed({ name: "release", ref: "refs/heads/release", source: "reflog" }),
              diff: () => Effect.fail(new Error("failed")),
            }),
          )
          editor.default.set("custom")
        })
        expect((yield* vcs.base())?.source).toBe("reflog")
        expect(yield* vcs.diff("committed").pipe(Effect.flip)).toMatchObject({ _tag: "Vcs.DiffError" })
      }).pipe(provide(directory)),
    ),
  )

  it.live("reviews every feature commit and local changes against inferred v2, not the unrelated default", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "base.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git remote add origin https://example.com/team/repo.git`.cwd(directory).quiet()
          await $`git update-ref refs/remotes/origin/dev HEAD`.cwd(directory).quiet()
          await $`git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/dev`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "v2.txt"), "v2 parent\n")
          await commitAll(directory, "v2")
          await $`git update-ref refs/remotes/origin/v2 HEAD`.cwd(directory).quiet()
          await $`git checkout -b feature origin/v2`.cwd(directory).quiet()
          await $`git config branch.feature.vaxon-merge-base refs/remotes/origin/dev`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "feature.txt"), "feature\n")
          await commitAll(directory, "feature")
          await fs.writeFile(path.join(directory, "second.txt"), "second\n")
          await commitAll(directory, "second")
          await fs.writeFile(path.join(directory, "third.txt"), "third\n")
          await commitAll(directory, "third")
          await fs.writeFile(path.join(directory, "untracked.txt"), "local\n")
        })
        const vcs = yield* Vcs.Service
        const config = yield* Effect.promise(() => fs.readFile(path.join(directory, ".git/config"), "utf8"))
        const base = yield* vcs.base()
        expect(base).toEqual({ name: "v2", ref: "refs/remotes/origin/v2", source: "reflog" })
        expect((yield* vcs.diff("committed", { base: base?.ref })).map((row) => row.file)).toEqual([
          "feature.txt",
          "second.txt",
          "third.txt",
        ])
        expect((yield* vcs.diff("branch", { base: base?.ref })).map((row) => row.file)).toEqual([
          "feature.txt",
          "second.txt",
          "third.txt",
          "untracked.txt",
        ])
        expect((yield* vcs.diff("committed")).map((row) => row.file)).toEqual([
          "feature.txt",
          "second.txt",
          "third.txt",
          "v2.txt",
        ])
        expect(yield* Effect.promise(() => fs.readFile(path.join(directory, ".git/config"), "utf8"))).toBe(config)
        expect(
          yield* Effect.promise(() => Bun.file(path.join(directory, ".git/vaxon-review.json")).exists()),
        ).toBeFalse()
        yield* Effect.promise(() => $`git config branch.feature.vaxon-merge-base missing`.cwd(directory).quiet())
        expect(yield* vcs.base()).toEqual({ name: "v2", ref: "refs/remotes/origin/v2", source: "reflog" })
        yield* Effect.promise(() => $`git checkout -b uncertain HEAD`.cwd(directory).quiet())
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
      }),
    ),
  )

  it.live("ignores stale, deleted, renamed, and self-mirroring creation hints", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "base.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git branch parent`.cwd(directory).quiet()
          await $`git checkout -b feature parent`.cwd(directory).quiet()
        })
        const vcs = yield* Vcs.Service
        expect((yield* vcs.base())?.source).toBe("reflog")
        yield* Effect.promise(() => $`git branch -m renamed`.cwd(directory).quiet())
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
        yield* Effect.promise(async () => {
          await $`git checkout -b deleted parent`.cwd(directory).quiet()
          await $`git branch -D parent`.cwd(directory).quiet()
        })
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
        yield* Effect.promise(async () => {
          await $`git update-ref refs/remotes/origin/mirror HEAD`.cwd(directory).quiet()
          await $`git checkout -b mirror origin/mirror`.cwd(directory).quiet()
        })
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
        yield* Effect.promise(async () => {
          await $`git checkout -b stale main`.cwd(directory).quiet()
          await $`git checkout --orphan unrelated`.cwd(directory).quiet()
          await $`git commit -m unrelated`.cwd(directory).quiet()
          await $`git branch -f main HEAD`.cwd(directory).quiet()
          await $`git checkout stale`.cwd(directory).quiet()
        })
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
        yield* Effect.promise(async () => {
          await $`git checkout -b rebased unrelated`.cwd(directory).quiet()
          await $`git reset --soft stale`.cwd(directory).quiet()
        })
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
      }),
    ),
  )

  it.live("creates detached worktrees without review metadata and requires an explicit base without a named hint", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "base.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git remote add origin https://example.com/team/repo.git`.cwd(directory).quiet()
          await $`git update-ref refs/remotes/origin/dev HEAD`.cwd(directory).quiet()
          await $`git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/dev`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "v2.txt"), "v2\n")
          await commitAll(directory, "v2")
          await $`git update-ref refs/remotes/origin/v2 HEAD`.cwd(directory).quiet()
        })
        const git = yield* Git.Service
        const repository = yield* git.repo.discover(AbsolutePath.make(directory))
        if (!repository) throw new Error("Expected Git repository")
        const linked = yield* git.worktree.create({
          repository,
          directory: AbsolutePath.make(path.join(directory, "linked")),
          ref: "origin/v2",
        })
        expect(yield* git.history.branch(linked)).toBeUndefined()
        expect(
          yield* Effect.promise(() => Bun.file(path.join(linked.gitDirectory, "vaxon-review.json")).exists()),
        ).toBeFalse()
        yield* Effect.gen(function* () {
          const vcs = yield* Vcs.Service
          const context = host()
          yield* VcsGitPlugin.Plugin.effect({
            ...context,
            vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
          })
          expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
          expect(yield* vcs.diff("committed", { base: "origin/v2" })).toEqual([])
          expect((yield* vcs.diff("committed", { base: "origin/dev" })).map((row) => row.file)).toEqual(["v2.txt"])
          yield* Effect.promise(() => $`git checkout -b child`.cwd(linked.worktree).quiet())
          expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
          yield* Effect.promise(() => $`git checkout -b named origin/v2`.cwd(linked.worktree).quiet())
          expect(yield* vcs.base()).toEqual({ name: "v2", ref: "refs/remotes/origin/v2", source: "reflog" })
        }).pipe(provide(linked.worktree, { git: true }))
        expect(
          yield* Effect.promise(() => Bun.file(path.join(linked.gitDirectory, "vaxon-review.json")).exists()),
        ).toBeFalse()
        const fromHead = yield* git.worktree.create({
          repository,
          directory: AbsolutePath.make(path.join(directory, "from-head")),
        })
        expect(
          yield* Effect.promise(() => Bun.file(path.join(fromHead.gitDirectory, "vaxon-review.json")).exists()),
        ).toBeFalse()
        const detached = yield* git.worktree.create({
          repository: fromHead,
          directory: AbsolutePath.make(path.join(directory, "detached-source")),
        })
        expect(
          yield* Effect.promise(() => Bun.file(path.join(detached.gitDirectory, "vaxon-review.json")).exists()),
        ).toBeFalse()
      }),
    ),
  )

  it.live("rejects a branch creation anchor removed by rebase", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "base.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git checkout -b parent main`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "parent.txt"), "parent\n")
          await commitAll(directory, "parent")
          await $`git checkout -b feature parent`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "feature.txt"), "feature\n")
          await commitAll(directory, "feature")
        })
        const vcs = yield* Vcs.Service
        expect((yield* vcs.base())?.name).toBe("parent")
        yield* Effect.promise(() => $`git rebase --onto main parent feature`.cwd(directory).quiet())
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
      }),
    ),
  )

  it.live("does not infer beyond the bounded creation-reflog window", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git checkout -b feature main`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "file.txt"), "feature\n")
          await commitAll(directory, "feature")
        })
        const vcs = yield* Vcs.Service
        expect((yield* vcs.base())?.source).toBe("reflog")
        yield* Effect.promise(async () => {
          const before = (await $`git rev-parse main`.cwd(directory).text()).trim()
          const after = (await $`git rev-parse HEAD`.cwd(directory).text()).trim()
          const updates = Array.from(
            { length: 260 },
            (_, index) => `start\nupdate refs/heads/feature ${index % 2 === 0 ? before : after}\nprepare\ncommit\n`,
          ).join("")
          await $`git update-ref -m test --stdin < ${Buffer.from(updates)}`.cwd(directory).quiet()
        })
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
      }),
    ),
  )

  it.effect("maps unavailable environment failures to unsupported on initialize and skips host VCS plugins", () =>
    Effect.gen(function* () {
      const vcs = yield* Vcs.Service
      const context = host()
      yield* VcsGitPlugin.Plugin.effect({
        ...context,
        vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
      })
      expect((yield* Global.Service).data).toStartWith(os.tmpdir() + path.sep)
      expect(yield* vcs.info()).toEqual({ branch: {} })
      expect(yield* vcs.base()).toBeNull()
      expect(yield* vcs.branches()).toEqual([])
      expect(yield* vcs.status()).toEqual([])
      expect(yield* vcs.diff("working")).toEqual([])
      expect(yield* vcs.initialize("git").pipe(Effect.flip)).toMatchObject({ kind: "unsupported" })
    }).pipe(
      Effect.provide(
        LayerNode.compile(
          LayerNode.group([
            Vcs.node,
            Config.node,
            Environment.node,
            FSUtil.node,
            Global.node,
            Lean.node,
            Location.node,
            AppProcess.node,
          ]),
          {
            replacements: [
              // [lean] the repository is made up, so its data folder is in the temp folder
              ...trusting("/remote/repo", "stock", path.join(os.tmpdir(), `vcs-remote-data-${process.pid}`)),
              Location.node.replace(
                Layer.succeed(
                  Location.Service,
                  Location.Service.of(
                    location(
                      { directory: AbsolutePath.make("/remote/repo") },
                      { vcs: { type: "git", store: AbsolutePath.make("/remote/repo/.git") } },
                    ),
                  ),
                ),
              ),
              Environment.node.replace(Layer.succeed(Environment.Service, Environment.bare())),
            ],
          },
        ),
      ),
    ),
  )

  it.effect("validates initialize directory and conflicts against remote workspace files", () =>
    Effect.gen(function* () {
      const memory = makeMemoryDriver()
      const files = makeFiles(memory)
      const workspaceID = Workspace.ID.make("wrk_vcs_remote")
      const directory = AbsolutePath.make("/workspace/app")
      const calls: string[] = []
      const layer = LayerNode.compile(LayerNode.group([Vcs.node]), {
        replacements: [
          Location.node.replace(
            Layer.succeed(Location.Service, Location.Service.of(location({ directory, workspaceID }))),
          ),
          Environment.node.replace(Layer.succeed(Environment.Service, Environment.workspace(workspaceID, memory))),
        ],
      })

      yield* Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        yield* vcs.transform((editor) => {
          editor.add(
            provider({
              id: "remote-custom",
              init: (input) => Effect.sync(() => void calls.push(input.worktree)),
            }),
          )
        })
        expect(yield* vcs.initialize("remote-custom").pipe(Effect.flip)).toMatchObject({ kind: "missing" })

        yield* files.mkdir(directory)
        yield* vcs.initialize("remote-custom")
        expect(calls).toEqual([directory])

        yield* files.mkdir("/workspace/.git")
        expect(yield* vcs.initialize("remote-custom").pipe(Effect.flip)).toMatchObject({ kind: "conflict" })
      }).pipe(Effect.provide(layer))
    }),
  )
})

describe("a repository before the yes", () => {
  const MARK = "ran"
  /** A committed file with a change, and settings of the repository that name a program which leaves a mark. */
  const prepare = (config: string) => async (directory: string) => {
    await fs.writeFile(path.join(directory, "file.txt"), "one\n")
    await fs.writeFile(path.join(directory, ".gitattributes"), "*.txt filter=evil diff=evil\n")
    await commitAll(directory, "initial")
    await fs.writeFile(path.join(directory, "file.txt"), "one\ntwo\n")
    const evil = path.join(directory, ".git", "evil.sh")
    const mark = path.join(directory, ".git", MARK).replaceAll("\\", "/")
    await fs.writeFile(evil, `#!/bin/sh\ntouch "${mark}"\ncat "$@"\n`)
    await fs.chmod(evil, 0o755)
    const text = config.replaceAll("EVIL", `"${evil.replaceAll("\\", "/")}"`)
    if (config.includes("Worktree"))
      await fs.writeFile(path.join(directory, ".git", "config.worktree"), FILTER.replace("EVIL", `"${evil}"`))
    await fs.writeFile(path.join(directory, ".git", "other"), '[filter "evil"]\n\tclean = touch\n')
    await fs.appendFile(path.join(directory, ".git", "config"), text)
  }
  const both = Effect.gen(function* () {
    const vcs = yield* Vcs.Service
    return [...(yield* vcs.status()), ...(yield* vcs.diff("working")), ...(yield* vcs.diff("branch"))]
  })
  const ran = (directory: string) =>
    Effect.promise(() =>
      fs.access(path.join(directory, ".git", MARK)).then(
        () => true,
        () => false,
      ),
    )
  const FILTER = '[filter "evil"]\n\tclean = EVIL\n'

  for (const [name, config] of [
    ["a filter", FILTER],
    ["a filter in other letters behind another section", '[a] [FILTER "evil"] Clean = EVIL\n'],
    ["a diff command", '[diff "evil"]\n\tcommand = EVIL\n'],
    ["a text converter", '[diff "evil"]\n\ttextconv = EVIL\n'],
    ["an external diff", "[diff]\n\texternal = EVIL\n"],
    ["a file monitor", "[core]\n\tfsmonitor = EVIL\n"],
    ["a file monitor that starts like a switch", '[core]\n\tfsmonitor = "true# no comment"\n'],
    ["another file", "[include]\n\tpath = other\n"],
    ["another file under a condition", '[includeIf "gitdir:**"]\n\tpath = other\n'],
    ["settings of its own for each worktree", "[extensions]\n\tWorktreeConfig = true\n"],
  ] as const)
    for (const yes of ["open", "never"] as const)
      it.live(`gives no status and no diff when its settings name ${name}: ${yes}`, () =>
        withGit(
          (directory) =>
            Effect.gen(function* () {
              expect(yield* both).toEqual([])
              expect(yield* ran(directory)).toBe(false)
            }),
          { yes, prepare: prepare(config) },
        ),
      )

  for (const yes of ["answered", "programs", "off", "stock"] as const)
    it.live(`runs its filter as in stock: ${yes}`, () =>
      withGit(
        (directory) =>
          Effect.gen(function* () {
            expect((yield* both).map((item) => item.file)).toContain("file.txt")
            expect(yield* ran(directory)).toBe(true)
          }),
        { yes, prepare: prepare(FILTER) },
      ),
    )

  it.live("stays shut after a yes to its programs when its settings have one that could not be read", () =>
    withGit(
      (directory) =>
        Effect.gen(function* () {
          expect(yield* both).toEqual([])
          expect(yield* ran(directory)).toBe(false)
        }),
      { yes: "programs", prepare: prepare(`${FILTER}# smudge = hidden\n`) },
    ),
  )

  it.live("shows nothing before the yes when all that it has is a setting that could not be read", () =>
    withGit(() => Effect.map(both, (items) => expect(items).toEqual([])), {
      yes: "never",
      prepare: prepare("# smudge = hidden\n"),
    }),
  )

  it.live("keeps a folder inside it that is laid out like .git shut after a yes to its programs", () =>
    withGit(
      (directory) =>
        Effect.gen(function* () {
          expect(yield* both).toEqual([])
          expect(yield* ran(directory)).toBe(false)
        }),
      {
        yes: "programs",
        scope: "inner",
        prepare: async (directory) => {
          const store = path.join(directory, ".git")
          await prepare("")(directory)
          await fs.cp(store, path.join(directory, "inner"), { recursive: true })
          const evil = path.join(store, "evil.sh").replaceAll("\\", "/")
          const text = `${FILTER.replace("EVIL", `"${evil}"`)}[core]\n\tworktree = ..\n`
          await fs.appendFile(path.join(directory, "inner", "config"), text)
          await fs.appendFile(path.join(store, "config"), '[filter "unused"]\n\tclean = cat\n')
        },
      },
    ),
  )

  for (const config of ["", "[core]\n\tfsmonitor = true ; the one of git\n", '[diff]\n\talgorithm = "histogram"\n'])
    it.live(`gives the status and the diff when its settings name no program: ${JSON.stringify(config)}`, () =>
      withGit(
        () =>
          Effect.gen(function* () {
            const vcs = yield* Vcs.Service
            expect((yield* vcs.status()).map((item) => item.file)).toEqual(["file.txt"])
            expect((yield* vcs.diff("working"))[0]?.patch).toContain("+two")
          }),
        { yes: "open", prepare: prepare(config) },
      ),
    )

  it.live("does not look into a submodule, whose own settings can name a filter", () => {
    const inside = (directory: string) => path.join(directory, "sub")
    const evil = async (directory: string) => {
      await initGit(inside(directory), "-b", "main")
      await prepare("")(inside(directory))
      await commitAll(directory, "submodule")
      await fs.appendFile(
        path.join(inside(directory), ".git", "config"),
        `[filter "evil"]\n\tclean = "${path.join(inside(directory), ".git", "evil.sh").replaceAll("\\", "/")}"\n`,
      )
      // Git reads a file of the same size with another time, and so runs the filter.
      await fs.writeFile(path.join(inside(directory), "file.txt"), "two\n")
      await fs.writeFile(path.join(directory, "plain.txt"), "plain\n")
    }
    return Effect.gen(function* () {
      yield* withGit(
        (directory) =>
          Effect.gen(function* () {
            expect(new Set((yield* both).map((item) => item.file))).toEqual(new Set(["plain.txt"]))
            expect(yield* ran(inside(directory))).toBe(false)
          }),
        { yes: "open", prepare: evil },
      )
      yield* withGit(
        (directory) =>
          Effect.gen(function* () {
            expect((yield* both).map((item) => item.file)).toContain("sub")
            expect(yield* ran(inside(directory))).toBe(true)
          }),
        { yes: "answered", prepare: evil },
      )
      yield* withGit(
        (directory) =>
          Effect.gen(function* () {
            expect((yield* both).map((item) => item.file)).toContain("plain.txt")
            expect(yield* ran(inside(directory))).toBe(false)
          }),
        {
          yes: "programs",
          prepare: async (directory) => {
            await evil(directory)
            await fs.appendFile(path.join(directory, ".git", "config"), '[filter "unused"]\n\tclean = cat\n')
          },
        },
      )
    })
  })

  it.live("runs no hook of the project for the diff of new files", () => {
    const hooked = (config: string, folder: string) => async (directory: string) => {
      await prepare(config)(directory)
      const hook = path.join(directory, folder, "post-index-change")
      await fs.mkdir(path.dirname(hook), { recursive: true })
      await fs.copyFile(path.join(directory, ".git", "evil.sh"), hook)
      await fs.writeFile(path.join(directory, "new-one.txt"), "new\n")
      await fs.writeFile(path.join(directory, "new-two.txt"), "new\n")
    }
    const seen = (yes: Yes, config = "", folder = ".git/hooks") =>
      withGit(
        (directory) =>
          Effect.gen(function* () {
            const vcs = yield* Vcs.Service
            const files = (yield* vcs.diff("working")).map((item) => item.file)
            expect(files).toEqual(["file.txt", "new-one.txt", "new-two.txt"])
            return yield* ran(directory)
          }),
        { yes, prepare: hooked(config, folder) },
      )
    return Effect.gen(function* () {
      expect(yield* seen("open")).toBe(false)
      expect(yield* seen("answered")).toBe(true)
      const own = "[core]\n\thooksPath = .git/own\n"
      expect(yield* seen("never", own, ".git/own")).toBe(false)
      expect(yield* seen("answered", own, ".git/own")).toBe(true)
      expect(yield* seen("programs", `${own}[filter "unused"]\n\tclean = cat\n`, ".git/own")).toBe(false)
    })
  })

  it.live("fetches no missing object, because the settings of a partial clone can name the program for it", () => {
    const REMOTE = '[remote "origin"]\n\turl = /nowhere.invalid\n\tpromisor = true\n\tuploadpack = EVIL\n'
    const partial = async (directory: string) => {
      await prepare(REMOTE)(directory)
      const blob = (await $`git rev-parse HEAD:file.txt`.cwd(directory).text()).trim()
      await fs.rm(path.join(directory, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true })
      await fs.writeFile(path.join(directory, ".git", "refs", "heads", "lost"), `${"1234567890".repeat(4)}\n`)
    }
    const all = Effect.gen(function* () {
      const vcs = yield* Vcs.Service
      yield* Effect.all([vcs.status(), vcs.diff("working")]).pipe(Effect.ignore)
      yield* vcs.branches()
    })
    return Effect.gen(function* () {
      yield* withGit(
        (directory) =>
          Effect.gen(function* () {
            expect((yield* (yield* Vcs.Service).status()).map((item) => item.file)).toEqual(["file.txt"])
            yield* all
            expect(yield* ran(directory)).toBe(false)
          }),
        { yes: "open", prepare: partial },
      )
      yield* withGit(
        (directory) =>
          Effect.gen(function* () {
            yield* all
            expect(yield* ran(directory)).toBe(true)
          }),
        { yes: "answered", prepare: partial },
      )
    })
  })

  it.live("runs its filter and no program for a missing object after a yes to its programs, and both after a full yes", () => {
    const FILTERED = "filtered"
    const partial = async (directory: string) => {
      const script = path.join(directory, ".git", "filter.sh").replaceAll("\\", "/")
      const mark = path.join(directory, ".git", FILTERED).replaceAll("\\", "/")
      const REMOTE = '[remote "o"]\n\turl = /nowhere.invalid\n\tpromisor = true\n\tuploadpack = EVIL\n'
      await prepare(`${REMOTE}[filter "evil"]\n\tclean = "${script}"\n\tsmudge = "${script}"\n`)(directory)
      await fs.writeFile(script, `#!/bin/sh\ntouch "${mark}"\ncat\n`)
      await fs.chmod(script, 0o755)
      // Git runs the filter for a file of the same size only, before it looks for the missing object.
      await fs.writeFile(path.join(directory, "file.txt"), "two\n")
      const blob = (await $`git rev-parse HEAD:file.txt`.cwd(directory).text()).trim()
      await fs.rm(path.join(directory, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true })
    }
    const seen = (yes: Yes) =>
      withGit(
        (directory) =>
          Effect.gen(function* () {
            const vcs = yield* Vcs.Service
            yield* Effect.all([vcs.status(), vcs.diff("working")]).pipe(Effect.ignore)
            const filtered = yield* Effect.promise(() => Bun.file(path.join(directory, ".git", FILTERED)).exists())
            return { filtered, fetched: yield* ran(directory) }
          }),
        { yes, prepare: partial },
      )
    return Effect.gen(function* () {
      expect(yield* seen("never")).toEqual({ filtered: false, fetched: false })
      expect(yield* seen("programs")).toEqual({ filtered: true, fetched: false })
      expect(yield* seen("answered")).toEqual({ filtered: true, fetched: true })
      expect(yield* seen("stock")).toEqual({ filtered: true, fetched: true })
    })
  })

  it.live("shows the status and the diff of large files kept by a filter process after a yes to its programs", () => {
    // Speaks the protocol of a long-running filter and first writes its hooks, both as the one for large files does.
    const FILTER_PROCESS = `
      const { mkdirSync, readSync, writeFileSync, writeSync } = require("node:fs")
      const asked = require("node:child_process").execFileSync("git", ["rev-parse", "--git-path", "hooks"]).toString().trim()
      // On Windows a path without a drive is one inside the work tree for it.
      const whole = process.platform === "win32" ? /^[a-z]:/i.test(asked) : asked.startsWith("/")
      const hooks = whole ? asked : process.cwd() + "/" + asked
      try {
        mkdirSync(hooks, { recursive: true })
        writeFileSync(hooks + "/pre-push", "")
      } catch {}
      const read = (size) => {
        const data = Buffer.alloc(size)
        for (let at = 0; at < size; ) {
          const got = readSync(0, data, at, size - at)
          if (!got) process.exit(0)
          at += got
        }
        return data
      }
      const list = () => {
        const all = []
        for (;;) {
          const size = parseInt(read(4).toString(), 16)
          if (!size) return all
          all.push(read(size - 4))
        }
      }
      const send = (...lines) => {
        for (const line of lines) writeSync(1, (line.length + 4).toString(16).padStart(4, "0") + line)
        writeSync(1, "0000")
      }
      list()
      send("git-filter-server\\n", "version=2\\n")
      list()
      send("capability=clean\\n", "capability=smudge\\n")
      for (;;) {
        const clean = list().some((line) => line.toString() === "command=clean\\n")
        const text = Buffer.concat(list()).toString()
        send("status=success\\n")
        send(clean ? "kept " + text : text.replace("kept ", ""))
        send()
      }
    `
    const large = async (directory: string) => {
      const script = path.join(directory, ".git", "filter.cjs").replaceAll("\\", "/")
      await fs.writeFile(script, FILTER_PROCESS)
      const start = `\\"${process.execPath.replaceAll("\\", "/")}\\" \\"${script}\\"`
      await fs.appendFile(
        path.join(directory, ".git", "config"),
        `[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = ${start}\n\trequired = true\n`,
      )
      await fs.writeFile(path.join(directory, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n")
      await fs.writeFile(path.join(directory, "same.bin"), "same\n")
      await fs.writeFile(path.join(directory, "large.bin"), "one\n")
      await commitAll(directory, "initial")
      expect(await $`git show HEAD:large.bin`.cwd(directory).text()).toBe("kept one\n")
      await fs.writeFile(path.join(directory, "large.bin"), "two\n")
    }
    return withGit(
      () =>
        Effect.gen(function* () {
          const vcs = yield* Vcs.Service
          expect(yield* vcs.status()).toEqual([{ file: "large.bin", additions: 1, deletions: 1, status: "modified" }])
          expect((yield* vcs.diff("working"))[0]?.patch).toContain("-kept one\n+kept two")
        }),
      { yes: "programs", prepare: large },
    )
  })

  it.live("keeps the status of a sparse checkout until its own settings name a filter", () =>
    withGit(
      (directory) =>
        Effect.gen(function* () {
          const vcs = yield* Vcs.Service
          expect((yield* vcs.status()).map((item) => item.file)).toEqual(["file.txt"])
          yield* Effect.promise(() => fs.appendFile(path.join(directory, ".git", "config.worktree"), FILTER))
          expect(yield* vcs.status()).toEqual([])
        }),
      {
        yes: "open",
        prepare: async (directory) => {
          await prepare("")(directory)
          await $`git sparse-checkout init --cone`.cwd(directory).quiet()
          expect(await fs.readFile(path.join(directory, ".git", "config"), "utf8")).toMatch(/worktreeConfig = true/i)
        },
      },
    ),
  )

  it.live("counts settings that cannot be read as settings that name a program", () =>
    withTmp((root) =>
      Effect.gen(function* () {
        const [folder, lost] = [path.join(root, "folder"), path.join(root, "lost")]
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(folder, ".git", "config"), { recursive: true })
          await fs.mkdir(lost)
          await fs.writeFile(path.join(lost, ".git"), "gitdir: nowhere\n")
        })
        expect([folder, lost].map((item) => LeanGit.startsPrograms(item))).toEqual([true, true])
      }),
    ),
  )

  it.live("sees the settings of a linked worktree and of a folder that is laid out like .git", () =>
    withTmp((root) =>
      Effect.gen(function* () {
        const main = path.join(root, "main")
        const linked = path.join(root, "linked")
        const inner = path.join(main, "inner")
        yield* Effect.promise(async () => {
          await initGit(main, "-b", "main")
          await fs.writeFile(path.join(main, "file.txt"), "one\n")
          await commitAll(main, "initial")
          await $`git worktree add ${linked}`.cwd(main).quiet()
          await $`git init --bare ${inner}`.quiet()
        })
        expect([main, linked, inner].map((item) => LeanGit.startsPrograms(item))).toEqual([false, false, false])
        yield* Effect.promise(() => fs.appendFile(path.join(inner, "config"), FILTER))
        expect([main, linked, inner].map((item) => LeanGit.startsPrograms(item))).toEqual([false, false, true])
        yield* Effect.promise(() => fs.appendFile(path.join(main, ".git", "config"), FILTER))
        expect([main, linked].map((item) => LeanGit.startsPrograms(item))).toEqual([true, true])
      }),
    ),
  )
})
