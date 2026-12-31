import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Fiber, Layer, Stream } from "effect"
import type { ChildProcess } from "effect/process"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { FSUtil } from "@vaxon/util/fs-util"
import { Global } from "@vaxon/util/global"
import { AppProcess } from "@vaxon/util/process"
import { Bus } from "@vaxon/core/bus"
import { Config } from "@vaxon/core/config"
import { Environment } from "@vaxon/core/environment/index"
import { Lean } from "@vaxon/core/lean"
import { Location } from "@vaxon/core/location"
import { AbsolutePath } from "@vaxon/core/schema"
import { Vcs } from "@vaxon/core/vcs"
import { VcsHgPlugin } from "@vaxon/core/plugin/vcs/hg"
import { FileSystem } from "@vaxon/schema/filesystem"
import { VcsEvent } from "@vaxon/schema/vcs-event"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { host } from "./plugin/host"

const describeHg = Bun.which("hg") ? describe : describe.skip

/** How a folder stands with the user: a question is `open`, was `answered`, or was `never` asked; `off` and `stock` ask nobody. */
type Yes = "open" | "answered" | "never" | "off" | "stock"
const trusting = (directory: string, yes: Yes) => {
  const data = path.join(directory, "..", `${path.basename(directory)}-data`)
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
            if (yes !== "answered") return
            await fs.writeFile(path.join(data, "trust.json"), JSON.stringify({ [await fs.realpath(directory)]: ["a"] }))
          })
          const question = Effect.succeed(yes === "open" ? ({ hash: "b" } as never) : undefined)
          return { ...config, trust: { question } as never }
        }),
      ).pipe(Layer.provide(Config.testLayer())),
    ),
  ]
}

const provide = (directory: string, yes: Yes = "stock", calls?: ChildProcess.CommandOptions[]) =>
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
      ]),
      {
        replacements: [
          ...trusting(directory, yes),
          ...(calls
            ? [
                AppProcess.node.replace(
                  Layer.succeed(AppProcess.Service, {
                    run: (command: ChildProcess.StandardCommand) =>
                      Effect.sync(() => {
                        calls.push(command.options)
                        return { exitCode: 0, stdout: Buffer.from(""), stderr: Buffer.from("") }
                      }),
                  } as never),
                ),
              ]
            : []),
          Location.node.replace(
            Layer.succeed(
              Location.Service,
              Location.Service.of(
                location(
                  { directory: AbsolutePath.make(directory) },
                  { vcs: { type: "hg", store: AbsolutePath.make(path.join(directory, ".hg")) } },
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

const withHg = <A, E, R>(f: (directory: string) => Effect.Effect<A, E, R>) =>
  withTmp((directory) =>
    Effect.promise(() => hg(directory, "init")).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const vcs = yield* Vcs.Service
          const context = host()
          yield* VcsHgPlugin.Plugin.effect({
            ...context,
            vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
          })
          return yield* f(directory)
        }).pipe(provide(directory)),
      ),
    ),
  )

async function hg(directory: string, ...args: string[]) {
  await $`hg ${args}`
    .cwd(directory)
    .env({ ...process.env, HGPLAIN: "1" })
    .quiet()
}

async function commitAll(directory: string, message: string) {
  await hg(directory, "commit", "-A", "-q", "-m", message, "-u", "test")
}

it.live("Mercurial rejects unsupported review modes and bases without requiring hg", () =>
  withTmp((directory) =>
    Effect.gen(function* () {
      const vcs = yield* Vcs.Service
      const context = host()
      yield* VcsHgPlugin.Plugin.effect({
        ...context,
        vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
      })
      expect(yield* vcs.base()).toBeNull()
      expect(yield* vcs.diff("committed").pipe(Effect.flip)).toMatchObject({ _tag: "Vcs.DiffError" })
      expect(yield* vcs.diff("branch", { base: "release" }).pipe(Effect.flip)).toMatchObject({ _tag: "Vcs.DiffError" })
    }).pipe(provide(directory)),
  ),
)

/** The variables of every hg call for the status, the diff and the branch. */
const variables = (yes: Yes) =>
  withTmp((directory) => {
    const calls: ChildProcess.CommandOptions[] = []
    return Effect.gen(function* () {
      const vcs = yield* Vcs.Service
      const context = host()
      yield* VcsHgPlugin.Plugin.effect({
        ...context,
        vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
      })
      yield* vcs.status()
      yield* vcs.diff("working")
      yield* vcs.diff("branch")
      expect(calls.length).toBeGreaterThan(4)
      return calls.map((options) => options.env)
    }).pipe(provide(directory, yes, calls))
  })

for (const yes of ["open", "never"] as const)
  it.live(`Mercurial leaves out the settings of the repository before the yes: ${yes}`, () =>
    Effect.gen(function* () {
      for (const env of yield* variables(yes)) expect(env).toEqual({ HGPLAIN: "1", HGRCSKIPREPO: "1" })
    }),
  )

for (const yes of ["answered", "off", "stock"] as const)
  it.live(`Mercurial takes the settings of the repository as in stock: ${yes}`, () =>
    Effect.gen(function* () {
      for (const env of yield* variables(yes)) expect(env).toStrictEqual({ HGPLAIN: "1" })
    }),
  )

describeHg("Vcs mercurial", () => {
  it.live("reports modified, missing, and untracked files", () =>
    withHg((directory) =>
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

  it.live("diffs the working copy with synthesized untracked and missing patches", () =>
    withHg((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "keep.txt"), "one\ntwo\n")
          await fs.writeFile(path.join(directory, "gone.txt"), "bye\n")
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "keep.txt"), "one\nthree\n")
          await fs.rm(path.join(directory, "gone.txt"))
          await fs.writeFile(path.join(directory, "spaced name.txt"), "hello\n")
        })
        const vcs = yield* Vcs.Service
        const diff = yield* vcs.diff("working")
        expect(diff.map((item) => ({ file: item.file, status: item.status }))).toEqual([
          { file: "gone.txt", status: "deleted" },
          { file: "keep.txt", status: "modified" },
          { file: "spaced name.txt", status: "added" },
        ])
        expect(diff[0].patch).toContain("-bye")
        expect(diff[1].patch).toContain("-two")
        expect(diff[1].patch).toContain("+three")
        expect(diff[1].additions).toBe(1)
        expect(diff[1].deletions).toBe(1)
        expect(diff[2].patch).toContain("+hello")
        expect(diff[2].additions).toBe(1)
      }),
    ),
  )

  it.live("caches branch info and publishes branch metadata changes", () =>
    withHg((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "one\n")
          await commitAll(directory, "initial")
        })
        const vcs = yield* Vcs.Service
        const bus = yield* Bus.Service
        expect(yield* vcs.info()).toEqual({ provider: "hg", branch: { current: "default", default: "default" } })

        const updated = yield* bus
          .subscribe(VcsEvent.BranchUpdated)
          .pipe(Stream.take(1), Stream.runHead, Effect.forkScoped({ startImmediately: true }))
        yield* Effect.promise(() => hg(directory, "branch", "-q", "feature"))
        expect(yield* vcs.info()).toEqual({ provider: "hg", branch: { current: "default", default: "default" } })

        yield* bus.publish(FileSystem.Event.Changed, {
          file: path.join(directory, ".hg", "branch"),
          event: "change",
        })
        expect(yield* Fiber.join(updated)).toMatchObject({
          _tag: "Some",
          value: { location: { directory }, data: { branch: "feature" } },
        })
        expect(yield* vcs.info()).toEqual({ provider: "hg", branch: { current: "feature", default: "default" } })
      }),
    ),
  )

  it.live("respects the context option", () =>
    withHg((directory) =>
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

  it.live("diffs before the first commit", () =>
    withHg((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "tracked.txt"), "a\nb\n")
          await hg(directory, "add", "-q", "tracked.txt")
          await fs.writeFile(path.join(directory, "loose.txt"), "hello\n")
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.status()).toEqual([
          { file: "loose.txt", additions: 1, deletions: 0, status: "added" },
          { file: "tracked.txt", additions: 2, deletions: 0, status: "added" },
        ])
        const diff = yield* vcs.diff("working")
        expect(diff).toHaveLength(2)
        expect(diff[0].patch).toContain("+hello")
        expect(diff[1].patch).toContain("+a")
      }),
    ),
  )

  it.live("diffs a named branch against the default branch", () =>
    withHg((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "one\n")
          await commitAll(directory, "initial")
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.diff("branch")).toEqual([])

        yield* Effect.promise(async () => {
          await hg(directory, "branch", "-q", "feature")
          await fs.writeFile(path.join(directory, "file.txt"), "one\ntwo\n")
          await commitAll(directory, "feature change")
        })
        const diff = yield* vcs.diff("branch")
        expect(diff.map((item) => ({ file: item.file, status: item.status }))).toEqual([
          { file: "file.txt", status: "modified" },
        ])
        expect(diff[0].patch).toContain("+two")
      }),
    ),
  )
})
