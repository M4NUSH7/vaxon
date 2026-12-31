import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Config } from "@vaxon/core/config"
import { AppNodeBuilder } from "@vaxon/core/effect/app-node-builder"
import { Environment } from "@vaxon/core/environment/index"
import { WorkspaceConnector } from "@vaxon/core/environment/workspace-connector"
import { FileMutation } from "@vaxon/core/file-mutation"
import { FileWrite } from "@vaxon/core/file-write"
import { Git } from "@vaxon/core/git"
import { Lean } from "@vaxon/core/lean"
import { LeanGit } from "@vaxon/core/lean-git"
import { Location } from "@vaxon/core/location"
import { LeanPlugin } from "@vaxon/core/plugin/lean"
import { VcsGitPlugin } from "@vaxon/core/plugin/vcs/git"
import { VcsHgPlugin } from "@vaxon/core/plugin/vcs/hg"
import { Project } from "@vaxon/core/project"
import { AbsolutePath } from "@vaxon/core/schema"
import { UsageLimits } from "@vaxon/core/usage-limits"
import { LeanKeys } from "@vaxon/lean/keys/index"
import { LeanRuntime } from "@vaxon/lean/runtime"
import { LeanTrust } from "@vaxon/lean/trust/index"
import { DEFAULTS, type Source } from "@vaxon/lean/settings"
import { Workspace } from "@vaxon/schema/workspace"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { FSUtil } from "@vaxon/util/fs-util"
import { Global } from "@vaxon/util/global"
import { AppProcess } from "@vaxon/util/process"
import { Effect, Layer, Sink, Stream } from "effect"
import { type ChildProcess, ChildProcessSpawner } from "effect/process"
import { initRepo } from "./fixture/git"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { host } from "./plugin/host"

const it = testEffect(LayerNode.compile(LayerNode.group([Git.node, FSUtil.node])))

// None is a real key. The OpenAI ones are a provider's only for the fixed list, and git signs in with the last one.
const VARIABLES = {
  MISTRAL_API_KEY: "made-up-provider-0a1b2c3d",
  OPENAI_API_KEY: "made-up-second-0a1b2c3d",
  OPENAI_API_KEY_2: "made-up-numbered-0a1b2c3d",
  GITHUB_TOKEN: "made-up-git-0a1b2c3d",
}
const ALL = Object.keys(VARIABLES).toSorted()
const CLEAN = ["GITHUB_TOKEN"]

const variables = Effect.acquireRelease(
  Effect.sync(() => {
    const before = Object.keys(VARIABLES).map((name) => [name, process.env[name]] as const)
    Object.assign(process.env, VARIABLES)
    return before
  }),
  (before) =>
    Effect.sync(() => {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }),
)

const ON: Source = { scope: "user", value: { keys: { enabled: true } } }
const OFF: Source = { scope: "user", value: {} }
const BROKEN: Source = { scope: "user", path: "/config/vaxon.jsonc", value: undefined, broken: true }

const place = (directory: string) =>
  Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory) })))

/** Opens a folder with these settings, as the engine does, until the scope ends. */
const open = Effect.fnUntraced(function* (directory: string, source: Source) {
  const runtime = yield* LeanRuntime.make({
    folders: { project: directory, lean: path.join(directory, ".lean"), data: path.join(directory, ".data") },
    sources: Effect.succeed([source]),
    write: () => Effect.void,
    features: [{ folder: "keys", switch: "keys", stage: "first", register: LeanKeys.register }],
  })
  const unused = host()
  yield* LeanPlugin.First.effect(
    host({
      integration: { ...unused.integration, transform: () => Effect.succeed({ dispose: Effect.void }) },
      provider: { ...unused.provider, transform: () => Effect.succeed({ dispose: Effect.void }) },
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(Lean.Service, runtime),
        place(directory),
        Layer.succeed(UsageLimits.Service, {} as never),
        Layer.succeed(FileMutation.Service, {} as never),
        Layer.succeed(FileWrite.Service, {} as never),
      ),
    ),
  )
})

/** A repository with a hook that writes down its environment. */
const repository = Effect.gen(function* () {
  const folder = yield* tmpdirScoped()
  yield* Effect.promise(async () => {
    await initRepo(folder.path)
    await fs.mkdir(path.join(folder.path, ".git", "hooks"), { recursive: true })
    const hook = path.join(folder.path, ".git", "hooks", "post-checkout")
    await fs.writeFile(hook, '#!/bin/sh\nenv > "$(git rev-parse --git-common-dir)/seen"\n')
    await fs.chmod(hook, 0o755)
  })
  return folder.path
})

/** The names a hook sees when the tool makes a worktree from this folder, a call that runs hooks. */
const hook = Effect.fnUntraced(function* (from: string, main = from) {
  const git = yield* Git.Service
  const found = yield* git.repo.discover(AbsolutePath.make(from))
  if (!found) throw new Error("no repository")
  const parent = yield* tmpdirScoped()
  const directory = path.join(parent.path, "linked")
  yield* git.worktree.create({ repository: found, directory: AbsolutePath.make(directory) })
  const text = yield* Effect.promise(() => fs.readFile(path.join(main, ".git", "seen"), "utf8"))
  return { directory, names: ALL.filter((name) => text.split(/\r?\n/).some((line) => line.startsWith(`${name}=`))) }
})

describe("a hook of a git call of the tool", () => {
  it.live("sees no provider key before any folder is open, and still the token of git", () =>
    Effect.gen(function* () {
      yield* variables
      expect((yield* hook(yield* repository)).names).toEqual(CLEAN)
    }),
  )

  it.live("sees no provider key while keys are removed, and still the token of git", () =>
    Effect.gen(function* () {
      yield* variables
      const folder = yield* repository
      yield* open(folder, ON)
      expect((yield* hook(folder)).names).toEqual(CLEAN)
    }),
  )

  it.live("sees everything with keys off", () =>
    Effect.gen(function* () {
      yield* variables
      const folder = yield* repository
      yield* open(folder, OFF)
      expect((yield* hook(folder)).names).toEqual(ALL)
    }),
  )

  it.live("follows the settings of its own folder, also from a worktree of it", () =>
    Effect.gen(function* () {
      yield* variables
      const [on, off] = [yield* repository, yield* repository]
      yield* open(on, ON)
      yield* open(off, OFF)
      const first = yield* hook(on)
      const second = yield* hook(off)
      expect(first.names).toEqual(CLEAN)
      expect(second.names).toEqual(ALL)
      expect((yield* hook(first.directory, on)).names).toEqual(CLEAN)
      expect((yield* hook(second.directory, off)).names).toEqual(ALL)
    }),
  )

  it.live("sees no provider key in a folder that is not open while an open one removes them, and none after it", () =>
    Effect.gen(function* () {
      yield* variables
      const [on, other] = [yield* repository, yield* repository]
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* open(on, ON)
          expect((yield* hook(other)).names).toEqual(CLEAN)
        }),
      )
      expect((yield* hook(other)).names).toEqual(CLEAN)
    }),
  )

  it.live("runs without the known provider keys when the settings cannot be read", () =>
    Effect.gen(function* () {
      yield* variables
      const folder = yield* repository
      yield* open(folder, BROKEN)
      expect((yield* hook(folder)).names).toEqual(CLEAN)
    }),
  )
})

/** What the adapters of a folder hand to the spawner for `init` and `info`. */
const passed = Effect.fnUntraced(function* (
  plugin: typeof VcsGitPlugin.Plugin | typeof VcsHgPlugin.Plugin,
  directory: string,
) {
  const options: ChildProcess.CommandOptions[] = []
  const processes = {
    run: (command: ChildProcess.StandardCommand) =>
      Effect.sync(() => {
        options.push(command.options)
        return { exitCode: 0, stdout: Buffer.from(""), stderr: Buffer.from("") }
      }),
  }
  const adapters: {
    init: (input: { worktree: string }) => Effect.Effect<unknown, unknown>
    info: () => Effect.Effect<unknown, unknown>
  }[] = []
  const unused = host()
  yield* plugin
    .effect(
      host({
        vcs: {
          ...unused.vcs,
          transform: (change: (editor: never) => unknown) =>
            Effect.sync(() => {
              change({ add: (item: (typeof adapters)[number]) => void adapters.push(item) } as never)
              return { dispose: Effect.void }
            }),
        } as never,
      }),
    )
    .pipe(
      Effect.provide(
        Layer.mergeAll(
          place(directory),
          Layer.succeed(AppProcess.Service, processes as never),
          Layer.succeed(Environment.Service, { local: true } as never),
          Layer.succeed(Lean.Service, {} as never),
          Config.testLayer(),
          Global.layerWith({ data: path.join(directory, ".data") }),
          LayerNode.compile(FSUtil.node),
        ),
      ),
    )
  yield* adapters[0]!.init({ worktree: directory })
  yield* adapters[0]!.info()
  expect(options.length).toBeGreaterThan(1)
  return options
})

const GONE = { MISTRAL_API_KEY: undefined, OPENAI_API_KEY: undefined }

describe("the adapters of a folder", () => {
  it.live("take provider keys away from git and hg and keep what they set themselves", () =>
    Effect.gen(function* () {
      yield* variables
      const folder = yield* tmpdirScoped()
      yield* open(folder.path, ON)
      for (const options of yield* passed(VcsGitPlugin.Plugin, folder.path)) {
        expect(options.extendEnv).toBe(true)
        expect(Object.keys(options.env ?? {})).toEqual(expect.arrayContaining(Object.keys(GONE)))
        expect(options.env).toMatchObject(GONE)
        expect(options.env).not.toHaveProperty("GITHUB_TOKEN")
      }
      for (const options of yield* passed(VcsHgPlugin.Plugin, folder.path)) {
        expect(options.extendEnv).toBe(true)
        expect(Object.keys(options.env ?? {})).toEqual(expect.arrayContaining(Object.keys(GONE)))
        expect(options.env).toMatchObject({ ...GONE, HGPLAIN: "1" })
        expect(options.env).not.toHaveProperty("GITHUB_TOKEN")
      }
    }),
  )

  it.live("hand over what they did before with keys off", () =>
    Effect.gen(function* () {
      yield* variables
      const folder = yield* tmpdirScoped()
      yield* open(folder.path, OFF)
      const [init, ...rest] = yield* passed(VcsGitPlugin.Plugin, folder.path)
      expect(init).toStrictEqual({ cwd: folder.path, stdin: "ignore" })
      for (const options of rest) expect(options.env).toBeUndefined()
      for (const options of yield* passed(VcsHgPlugin.Plugin, folder.path))
        expect(options).toStrictEqual({ cwd: folder.path, env: { HGPLAIN: "1" }, extendEnv: true, stdin: "ignore" })
    }),
  )
})

/** Answers every process with nothing and an error, and keeps what it was started with. */
const recorder = () => {
  const options: ChildProcess.CommandOptions[] = []
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (command._tag === "StandardCommand") options.push(command.options)
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      })
    }),
  )
  return { options, spawner }
}

describe("the barrier", () => {
  testEffect(Layer.empty).live("reaches no git call but those that find a project", () =>
    Effect.gen(function* () {
      const seen: string[] = []
      const layer = AppNodeBuilder.build(LayerNode.group([Git.node, FSUtil.node]), [
        AppProcess.node.replace(
          Layer.succeed(AppProcess.Service, {
            run: (command: ChildProcess.StandardCommand) =>
              Effect.sync(() => {
                const names = Object.keys(command.options.env ?? {}).filter((name) => name in LeanGit.BARRIER.env)
                seen.push([...command.args, ...names].join(" "))
                return { exitCode: 1, stdout: Buffer.from(""), stderr: Buffer.from("") }
              }),
          } as never),
        ),
      ])
      yield* Effect.gen(function* () {
        const git = yield* Git.Service
        const directory = AbsolutePath.make("/work/example")
        const repository = new Git.Repository({
          worktree: directory,
          gitDirectory: directory,
          commonDirectory: directory,
        })
        yield* git.repo.clone({ remote: "https://host.invalid/repo", directory }).pipe(Effect.ignore)
        yield* git.sync.fetchRemotes(repository).pipe(Effect.ignore)
        expect(seen).toEqual(["clone --depth 100 -- https://host.invalid/repo /work/example", "fetch --all --prune"])
        yield* git.history.rootCommits(repository).pipe(Effect.ignore, Effect.provideService(LeanGit.Barred, true))
        const none = process.platform === "win32" ? process.execPath.replaceAll("\\", "/") : "/dev/null"
        expect(seen[2]).toBe(
          `-c core.hooksPath=${none} rev-list --max-parents=0 HEAD GIT_ALLOW_PROTOCOL GIT_NO_LAZY_FETCH`,
        )
      }).pipe(Effect.provide(layer))
    }),
  )
})

describe("the calls that find a project", () => {
  const scenario = (opened: boolean, asks = false) =>
    Effect.gen(function* () {
      yield* variables
      const [folder, other] = [yield* tmpdirScoped(), yield* tmpdirScoped()]
      yield* Effect.promise(() => fs.mkdir(path.join(other.path, ".hg")))
      const remote = recorder()
      const local: ChildProcess.CommandOptions[] = []
      const layer = AppNodeBuilder.build(Project.node, [
        AppProcess.node.replace(
          Layer.succeed(AppProcess.Service, {
            run: (command: ChildProcess.StandardCommand) =>
              Effect.sync(() => {
                local.push(command.options)
                return { exitCode: 1, stdout: Buffer.from(""), stderr: Buffer.from("") }
              }),
          } as never),
        ),
        WorkspaceConnector.node.replace(
          Layer.succeed(
            WorkspaceConnector.Service,
            WorkspaceConnector.Service.of({
              connect: () => Effect.succeed({ spawner: remote.spawner }),
              connected: () => Effect.succeed(true),
            }),
          ),
        ),
      ])
      const find = Effect.gen(function* () {
        const project = yield* Project.Service
        yield* project.resolve(AbsolutePath.make(other.path), { persist: false, local: true })
        yield* project.resolve(AbsolutePath.make("/work/example"), {
          local: false,
          workspaceID: Workspace.ID.make("wrk_example"),
        })
      })
      if (opened) yield* open(folder.path, ON)
      yield* find.pipe(
        Effect.provide(layer),
        Effect.provideService(LeanTrust.Current, asks ? { notice: () => {} } : undefined),
      )
      expect(local).toHaveLength(1)
      expect(local[0]!.env).toMatchObject({ ...GONE, HGPLAIN: "1" })
      expect(Object.keys(local[0]!.env ?? {})).toEqual(expect.arrayContaining(Object.keys(GONE)))
      expect(remote.options.length).toBeGreaterThan(0)
      for (const options of remote.options) {
        expect(Object.keys(options.env ?? {})).toEqual(expect.arrayContaining(Object.keys(GONE)))
        expect(options.env).toMatchObject({ ...GONE, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" })
        expect(Object.keys(options.env ?? {}).some((name) => name in LeanGit.BARRIER.env)).toBe(asks)
      }
    })

  it.live("take provider keys away while an open folder removes them", () => scenario(true))
  it.live("take provider keys away before any folder is open", () => scenario(false))
  it.live("get the barrier in a workspace too while projects need a yes", () => scenario(true, true))
})

/** Texts that git reads without an error. */
const TEXTS = [
  "[core] # \\\nfsmonitor = evil.sh\n",
  '[diff "a"]\n\tcommand = ok # \\\n\ttextconv = hidden.sh\n',
  '[diff "a"]\n\tcommand = ok ; \\\n\ttextconv = hidden.sh\n',
  "; \\\n[core]\n# \\\nfsmonitor = evil.sh\n",
  '[diff "a"]\n\tcommand = one \\\n  two\\\nthree\n\ttextconv = four\n',
  '[diff "a"]\r\n\tcommand = one \\\r\n  two\r\n\ttextconv = four # \\\r\n\tcommand = five\r\n',
  '[diff "a"]\n\tcommand = "one # two ; three" four # five\n\ttextconv = a"#b"c;d\n',
  '[diff "a"]\n\tcommand = "one # \\\ntextconv = two"\n',
  '[filter "a"]\n\tclean = sh -c \\"one\\" \\\\ \\t \\n two\n\tsmudge = one\\\\\n\tprocess = two\n',
  '[core] fsmonitor = one\n[diff "a"] textconv = two\n[core] [diff "b"] textconv = three\n',
  '[DIFF "A.b \\" ] \\\\ c"]\n\tTextConv=one\n[diff.OLD]\n\tcommand = two\n[Diff]\n\tExternal = three\n',
  '[filter "a\u2028b"]\n\tclean = one\n',
  "\uFEFF[core]\n\tfsmonitor = one\n",
  "[core]\n\tfsmonitor\n\thooksPath = one\n\tbare = false\n",
  '[core]\n\tfsmonitor = t"ru"e\n\tsshCommand = one',
  "[core]\n\tfsmonitor = true \\\nthing\n\tsshCommand = one \\",
  '[merge "a"]\n\tname = one\n\tdriver = two "" \n[include]\n\tpath = "a b "\n[includeIf "onbranch:x"]\n\tpath = c\n',
  '[diff "a"]\n\n   \n\tcommand =   \n\ttextconv = one\n',
]
const IS_PROGRAM =
  /^(?:filter\..*\.(?:clean|smudge|process)|diff\..*\.(?:command|textconv)|diff\.external|merge\..*\.driver|core\.fsmonitor|include\.path|includeif\..*\.path)$/s

describe("the programs of .git/config", () => {
  it.live("are those that git itself reads in the file", () =>
    Effect.gen(function* () {
      const folder = yield* tmpdirScoped()
      const file = path.join(folder.path, ".git", "config")
      yield* Effect.promise(() => fs.mkdir(path.dirname(file)))
      for (const text of TEXTS) {
        yield* Effect.promise(() => fs.writeFile(file, text))
        const ran = Bun.spawnSync(["git", "config", "--file", file, "--list", "-z"])
        expect({ text, code: ran.exitCode }).toEqual({ text, code: 0 })
        const listed = ran.stdout
          .toString()
          .split("\0")
          .slice(0, -1)
          .map((item) => {
            const end = item.indexOf("\n")
            return end < 0
              ? { setting: item, value: undefined }
              : { setting: item.slice(0, end), value: item.slice(end + 1) }
          })
        const named = listed.filter(
          ({ setting, value }) =>
            value && IS_PROGRAM.test(setting) && !(setting === "core.fsmonitor" && value === "true"),
        )
        const found = LeanGit.programs(folder.path).lines.map((item) => item.setting)
        expect({ text, found }).toEqual({ text, found: named.map((item) => item.setting) })
        const all = LeanGit.entries(text).map(({ setting, value }) => ({ setting, value }))
        expect({ text, all }).toEqual({ text, all: listed })
      }
    }),
  )

  it.live("are still found after a line that git refuses", () =>
    Effect.gen(function* () {
      const folder = yield* tmpdirScoped()
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(folder.path, ".git"))
        const text = '[core\n[diff "a"]\n\t= x\n\tcommand = "open\n\tcommand = \\q\n\ttextconv = one\n'
        await fs.writeFile(path.join(folder.path, ".git/config"), text)
      })
      // The two lines before it are no entries, so the yes to this one is not enough.
      expect(LeanGit.programs(folder.path)).toEqual({
        lines: [{ setting: "diff.a.textconv", value: "one" }],
        unread: true,
      })
    }),
  )

  it.live("count as unread when the text has more places for them than were read", () =>
    Effect.gen(function* () {
      const folder = yield* tmpdirScoped()
      const file = path.join(folder.path, ".git", "config")
      yield* Effect.promise(() => fs.mkdir(path.dirname(file)))
      const unread = (text: string) =>
        Effect.promise(async () => {
          await fs.writeFile(file, text)
          return LeanGit.programs(folder.path).unread
        })
      for (const text of [
        '[filter "a"]\n\tclean = one\n# smudge = two\n',
        "[core] ; FSMonitor\t= one\n",
        '[diff "a"]\n\tcommand = "one; textconv = two"\n',
        '[diff "a"]\n\tcommand = "open\n',
        // A name without a value makes up for no place that was missed.
        "[core]\n\tfsmonitor\n# process = one\n",
      ])
        expect({ text, unread: yield* unread(text) }).toEqual({ text, unread: true })
      for (const text of [
        "",
        '[filter "a"] clean = one\n[core] fsmonitor=true\n[other]\n\tprocess = two\n\tmy-command = three\n',
        '[diff]\r\n\texternal = one\r\n[diff "command"]\r\n\ttextconv =\r\n# a command, no setting\r\n',
      ])
        expect({ text, unread: yield* unread(text) }).toEqual({ text, unread: false })
      yield* Effect.promise(() => fs.writeFile(path.join(folder.path, ".git", "config.worktree"), "# clean = one\n"))
      expect(yield* unread('[filter "a"]\n\tclean = one\n')).toBe(true)
    }),
  )

  it.live("have a yes only while the repository names exactly those of the answer", () =>
    Effect.gen(function* () {
      const folder = yield* tmpdirScoped()
      const directory = yield* Effect.promise(() => fs.realpath(folder.path))
      const data = path.join(directory, "data")
      const put = (file: string, text: string) =>
        Effect.promise(async () => {
          await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true })
          await fs.writeFile(path.join(directory, file), text)
        })
      const answers = (...hashes: string[]) => put("data/trust.json", JSON.stringify({ [directory]: hashes }))
      const read: string[] = []
      const trust = {
        question: Effect.succeed(undefined),
        allow: (hash: string) => Effect.sync(() => read.push(hash) < 0),
      }
      const lean = { settings: () => ({ ...DEFAULTS, trust: { enabled: true } }) }
      const waits = LeanGit.waiting(lean, trust, { directory, canonical: directory }).pipe(
        Effect.provide(Global.layerWith({ data })),
      )
      const yes = LeanGit.programsHash([{ setting: "diff.external", value: "one" }])

      yield* answers(yes)
      yield* put(".git/config", "[diff]\n\texternal = one\n")
      expect(yield* waits).toBe("rest")
      yield* put(".git/config", "[core]\n\tbare = false\n")
      expect(yield* waits).toBe("all")
      yield* put(".git/config", "[core]\n\thooksPath = hooks\n")
      expect(yield* waits).toBe("all")
      expect(read).toEqual([])
      yield* put(".git/config", "[diff]\n\texternal = two\n")
      expect(yield* waits).toBe("all")
      expect(read).toEqual([""])
      yield* put(".git/config", "[diff]\n\texternal = one\n# command = two\n")
      expect(yield* waits).toBe("all")
      expect(read).toEqual(["", ""])
      yield* answers(yes, "settings")
      expect(yield* waits).toBe(false)
    }),
  )
})
