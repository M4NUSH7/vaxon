import { describe, expect } from "bun:test"
import path from "node:path"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { Lean } from "@vaxon/core/lean"
import { AppNodeBuilder } from "@vaxon/core/effect/app-node-builder"
import { FileMutation } from "@vaxon/core/file-mutation"
import { FileWrite } from "@vaxon/core/file-write"
import { Formatter } from "@vaxon/core/formatter"
import { make as builtIns } from "@vaxon/core/formatter/builtins"
import { Location } from "@vaxon/core/location"
import { Session } from "@vaxon/schema/session"
import { SessionEnvironment } from "@vaxon/core/session/environment"
import { Shell } from "@vaxon/core/shell"
import { Global } from "@vaxon/util/global"
import { Config } from "@vaxon/core/config"
import { Mcp } from "@vaxon/core/mcp/index"
import { Permission } from "@vaxon/core/permission"
import { LeanPlugin } from "@vaxon/core/plugin/lean"
import { Pty } from "@vaxon/core/pty"
import { AbsolutePath } from "@vaxon/core/schema"
import { UsageLimits } from "@vaxon/core/usage-limits"
import type { Lean as Contract } from "@vaxon/lean/lean"
import { LeanRuntime } from "@vaxon/lean/runtime"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { FSUtil } from "@vaxon/util/fs-util"
import { AppProcess } from "@vaxon/util/process"
import { Context, Effect, Exit, Layer, PlatformError } from "effect"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity } from "./lib/tool"

/** Windows lets only an administrator make a link to a file. */
const unlessWindows = process.platform === "win32" ? it.live.skip : it.live

type State = "on" | "off" | "broken" | "missing" | "unreadable"

const register =
  (state: State): Contract.Register =>
  (lean) => {
    if (state === "missing") throw new Error("secret")
    return lean.provide("keys", {
      clean: (target, env) => {
        if (state === "broken") throw new Error("secret")
        return { ...env, EXAMPLE_SECRET: undefined, EXAMPLE_INHERITED: undefined, OS: undefined, CLEANED_FOR: target }
      },
    })
  }

const lean = (state: State) =>
  Layer.effect(
    Lean.Service,
    Effect.gen(function* () {
      const runtime = yield* LeanRuntime.make({
        folders: { project: "/project", lean: "/project/.lean", data: "/data" },
        sources: Effect.succeed([
          state === "unreadable"
            ? { scope: "user", path: "/config/vaxon.jsonc", value: undefined, broken: true }
            : { scope: "user", value: { keys: { enabled: state !== "off" } } },
        ]),
        write: () => Effect.void,
        features: [{ folder: "keys", switch: "keys", stage: "first", register: register(state) }],
      })
      yield* runtime.run("first", {} as never, {
        allowances: () => Effect.succeed([]),
        changeFiles: () => Effect.succeed([]),
      })
      return Lean.Service.of(runtime)
    }),
  )

const start = (directory: string, state: State) =>
  AppNodeBuilder.build(
    LayerNode.group([
      AppProcess.node,
      Formatter.node,
      Lean.node,
      Mcp.node,
      Pty.node,
      SessionEnvironment.node,
      Shell.node,
    ]),
    [
      Location.node.replace(
        Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory) }))),
      ),
      Lean.node.replace(lean(state)),
    ],
  )

/** A program that writes what it sees to a file. */
const program = (file: string) => [
  process.execPath,
  "-e",
  `require("node:fs").writeFileSync(${JSON.stringify(file)}, JSON.stringify(process.env))`,
]

const seen = Effect.fnUntraced(function* (file: string) {
  while (!existsSync(file) || !readFileSync(file, "utf8")) yield* Effect.sleep("20 millis")
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, string | undefined>
})

/** A folder, a variable that every started program inherits, and one that only Windows itself still has. */
const os = process.env.OS
const prepare = Effect.acquireRelease(
  Effect.promise(async () => {
    process.env.EXAMPLE_INHERITED = "secret"
    delete process.env.OS
    return tmpdir()
  }),
  (folder) =>
    Effect.promise(async () => {
      delete process.env.EXAMPLE_INHERITED
      if (os !== undefined) process.env.OS = os
      await folder[Symbol.asyncDispose]()
    }),
)

const server = Mcp.ServerName.make("example")
const session = Session.ID.make("ses_example")

/** The same program as a shell command. */
const command = (directory: string, file: string) => {
  const script = path.join(directory, "show.cjs")
  writeFileSync(script, program(file)[2]!)
  const windows = process.platform === "win32"
  return {
    shell: windows ? "powershell.exe" : "/bin/sh",
    command: `${windows ? "& " : ""}"${process.execPath}" "${script}"`,
  }
}

describe("a settings file with a mistake", () => {
  const settings = Effect.fnUntraced(function* (text: string) {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (folder) => Effect.promise(() => folder[Symbol.asyncDispose]()),
    )
    const file = path.join(directory.path, "vaxon.jsonc")
    writeFileSync(file, text)
    return yield* Effect.gen(function* () {
      const lean = yield* Lean.Service
      return { on: lean.settings().keys.enabled, problems: lean.problems() }
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(Lean.node, [
          Config.node.replace(Config.configured({ global: false, file })),
          Global.node.replace(Global.layerWith({ config: directory.path, home: directory.path, data: directory.path })),
          Location.node.replace(
            Layer.succeed(
              Location.Service,
              Location.Service.of(location({ directory: AbsolutePath.make(directory.path) })),
            ),
          ),
        ]),
      ),
    )
  })

  it.live("keeps the key removal on, whatever else is wrong", () =>
    Effect.gen(function* () {
      const own = yield* settings('{ "lean": { "keys": { "enabled": true }, "router": { "mode": "fast" } } }')
      expect(own.on).toBe(true)
      expect(own.problems.join()).toContain('lean.router.mode: "fast" is not allowed')
      expect((yield* settings('{ "model": 5, "lean": { "keys": { "enabled": true } } }')).on).toBe(true)
    }).pipe(Effect.scoped),
  )
})

describe("a settings file that cannot be read", () => {
  const ON = '{ "lean": { "keys": { "enabled": true } } }'
  const OFF = '{ "lean": { "keys": { "enabled": false } } }'
  const CUT = ON.slice(0, -1)
  /** The settings of one project; `denied` is a file that the system does not let anyone read, `linked` the user's. */
  const open = Effect.fnUntraced(function* (
    texts: { user?: string; project?: string },
    denied = false,
    linked = false,
  ) {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (folder) => Effect.promise(() => folder[Symbol.asyncDispose]()),
    )
    const files = {
      user: path.join(directory.path, "config", "vaxon.jsonc"),
      project: path.join(directory.path, "project", "vaxon.jsonc"),
    }
    for (const name of ["user", "project"] as const) {
      mkdirSync(path.dirname(files[name]))
      if (texts[name] !== undefined) writeFileSync(files[name], texts[name])
    }
    if (linked) {
      const real = path.join(directory.path, "dotfiles", "settings.jsonc")
      mkdirSync(path.dirname(real))
      writeFileSync(real, readFileSync(files.user))
      rmSync(files.user)
      symlinkSync(real, files.user)
    }
    const context = yield* Layer.build(
      AppNodeBuilder.build(LayerNode.group([Lean.node, Config.node]), [
        Config.node.replace(Config.configured({ system: false, claude: false })),
        Global.node.replace(
          Global.layerWith({ config: path.dirname(files.user), home: directory.path, data: directory.path }),
        ),
        Location.node.replace(
          Layer.succeed(
            Location.Service,
            Location.Service.of(location({ directory: AbsolutePath.make(path.dirname(files.project)) })),
          ),
        ),
        ...(denied
          ? [
              FSUtil.node.replace(
                Layer.effect(
                  FSUtil.Service,
                  Effect.map(FSUtil.Service, (fs) =>
                    FSUtil.Service.of({
                      ...fs,
                      readFileStringSafe: (file) =>
                        file === files.user ? Effect.succeed(undefined) : fs.readFileStringSafe(file),
                    }),
                  ),
                ).pipe(Layer.provide(AppNodeBuilder.build(FSUtil.node))),
              ),
            ]
          : []),
      ]),
    )
    const lean = Context.get(context, Lean.Service)
    const config = Context.get(context, Config.Service)
    const removing = lean.removing.pipe(Effect.catch((error) => Effect.succeed(error.message)))
    return {
      files,
      removing,
      problems: () => lean.problems().join("\n"),
      settings: lean.settings,
      entries: config.entries(),
      write: Effect.fnUntraced(function* (name: "user" | "project", text: string | undefined) {
        if (text === undefined) rmSync(files[name])
        else writeFileSync(files[name], text)
        yield* config.reload!()
        yield* lean.refresh
        return yield* removing
      }),
    }
  })

  for (const [name, text] of [
    ["is not valid JSON", CUT],
    ["is refused as a whole", "[]"],
    ["may not be read", undefined],
  ] as const)
    it.live(`keeps everything from starting when it is the user's and ${name}, and is named`, () =>
      Effect.gen(function* () {
        const project = yield* open({ user: text ?? ON }, text === undefined)
        for (const message of [yield* project.removing, project.problems()]) {
          expect(message).toContain(project.files.user)
          expect(message).toMatch(/repair/i)
        }
        // The engine itself still sees no such file.
        expect((yield* project.entries).filter((entry) => entry.type === "document")).toEqual([])
      }).pipe(Effect.scoped),
    )

  it.live("starts everything again once it is repaired", () =>
    Effect.gen(function* () {
      const project = yield* open({ user: CUT })
      expect(yield* project.removing).toContain("Repair")
      expect(yield* project.write("user", ON)).toBe(true)
      expect(project.problems()).toBe("")
    }).pipe(Effect.scoped),
  )

  it.live("leaves the decision to the user when it is the project's, and is named", () =>
    Effect.gen(function* () {
      for (const [user, on] of [
        [ON, true],
        [OFF, false],
        [undefined, false],
      ] as const) {
        const project = yield* open({ user, project: CUT })
        expect(yield* project.removing).toBe(on)
        expect(project.problems()).toContain(project.files.project)
      }
    }).pipe(Effect.scoped),
  )

  it.live("is not the same as a missing or an empty one", () =>
    Effect.gen(function* () {
      for (const user of [undefined, "", " \n"]) {
        const project = yield* open({ user })
        expect(yield* project.removing).toBe(false)
        expect(project.problems()).toBe("")
      }
    }).pipe(Effect.scoped),
  )

  unlessWindows("is still the user's when it is a link to another folder", () =>
    Effect.gen(function* () {
      const text = '{ "lean": { "keys": { "enabled": true }, "keep_env": ["CI"], "budget": { "per_task": 9 } } }'
      const good = yield* open({ user: text }, false, true)
      expect(good.problems()).toBe("")
      expect(yield* good.removing).toBe(true)
      expect(good.settings()).toMatchObject({ keep_env: ["CI"], budget: { per_task: 9 } })
      const broken = yield* open({ user: CUT }, false, true)
      expect(yield* broken.removing).toContain("Repair")
    }).pipe(Effect.scoped),
  )

  for (const name of ["user", "project"] as const)
    it.live(`keeps its last good section while the tool runs (${name})`, () =>
      Effect.gen(function* () {
        const other = name === "user" ? "project" : "user"
        const project = yield* open({ [name]: ON })
        expect(yield* project.removing).toBe(true)
        for (const text of [CUT, "[]", "{ not json"]) {
          expect(yield* project.write(name, text)).toBe(true)
          expect(project.problems()).toContain(project.files[name])
        }
        // A change in another file does not make it forgotten.
        expect(yield* project.write(other, '{ "lean": { "log": { "enabled": true } } }')).toBe(true)
        expect(yield* project.write(name, OFF)).toBe(false)
        expect(project.problems()).toBe("")
        expect(yield* project.write(name, CUT)).toBe(false)
        expect(yield* project.write(name, ON)).toBe(true)
        expect(yield* project.write(name, undefined)).toBe(false)
        expect(project.problems()).toBe("")
      }).pipe(Effect.scoped),
    )
})

describe("a change of a settings file", () => {
  const folder = Effect.map(
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (made) => Effect.promise(() => made[Symbol.asyncDispose]()),
    ),
    (made) => made.path,
  )
  const change = (file: string, edit: (text: string) => string) =>
    Effect.gen(function* () {
      yield* Lean.change(yield* FSUtil.Service, file, (text) => Effect.sync(() => edit(text)))
    }).pipe(Effect.provide(AppNodeBuilder.build(FSUtil.node)))

  /** The files of this PC, but the first `times` swaps are refused, as Windows does while somebody reads the file. */
  const refusing = (times: number, meanwhile = () => {}) =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      let tries = 0
      const rename: typeof fs.rename = (from, to) =>
        Effect.suspend(() => {
          if (++tries > times) return fs.rename(from, to)
          meanwhile()
          return Effect.fail(
            PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "rename" }),
          )
        })
      return { fs: { ...fs, rename }, tries: () => tries }
    }).pipe(Effect.provide(AppNodeBuilder.build(FSUtil.node)))

  it.live("is saved also when somebody reads the file at that moment", () =>
    Effect.gen(function* () {
      const directory = yield* folder
      const file = path.join(directory, "vaxon.jsonc")
      writeFileSync(file, "a")
      const { fs, tries } = yield* refusing(3)
      yield* Lean.change(fs, file, (text) => Effect.succeed(`${text}+`))
      expect(tries()).toBe(4)
      expect(readFileSync(file, "utf8")).toBe("a+")
      expect(readdirSync(directory)).toEqual(["vaxon.jsonc"])

      // What another program writes while it waits is not lost.
      const other = yield* refusing(1, () => writeFileSync(file, "b"))
      yield* Lean.change(other.fs, file, (text) => Effect.succeed(`${text}+`))
      expect(readFileSync(file, "utf8")).toBe("b+")

      // A file that can never be replaced is told, and nothing is left over.
      const never = yield* refusing(Infinity)
      const exit = yield* Lean.change(never.fs, file, () => Effect.succeed("lost")).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(readFileSync(file, "utf8")).toBe("b+")
      expect(readdirSync(directory)).toEqual(["vaxon.jsonc"])
    }),
  )

  it.live("is applied again when another program wrote the file meanwhile", () =>
    Effect.gen(function* () {
      const directory = yield* folder
      const file = path.join(directory, "vaxon.jsonc")
      writeFileSync(file, "a")
      const seen: string[] = []
      yield* change(file, (text) => {
        if (seen.push(text) === 1) writeFileSync(file, "ab")
        return `${text}+`
      })
      expect(seen).toEqual(["a", "ab"])
      expect(readFileSync(file, "utf8")).toBe("ab+")
      expect(readdirSync(directory)).toEqual(["vaxon.jsonc"])
      // One that never rests is told, and keeps what the other program wrote.
      const exit = yield* change(file, (text) => {
        writeFileSync(file, `${text}b`)
        return "lost"
      }).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(readFileSync(file, "utf8")).toStartWith("ab+b")
      expect(readdirSync(directory)).toEqual(["vaxon.jsonc"])
    }).pipe(Effect.scoped),
  )

  unlessWindows("keeps a link and the rights of the file", () =>
    Effect.gen(function* () {
      const directory = yield* folder
      const [file, real] = [path.join(directory, "vaxon.jsonc"), path.join(directory, "real.jsonc")]
      writeFileSync(real, "a")
      chmodSync(real, 0o600)
      symlinkSync(real, file)
      yield* change(file, (text) => `${text}b`)
      expect(lstatSync(file).isSymbolicLink()).toBe(true)
      expect(readFileSync(real, "utf8")).toBe("ab")
      expect(statSync(real).mode & 0o777).toBe(0o600)
    }).pipe(Effect.scoped),
  )
})

describe("key removal", () => {
  const environment = { EXAMPLE_SECRET: "secret", EXAMPLE_OTHER: "visible" }
  for (const state of ["on", "off"] as const) {
    it.live(`a local MCP server ${state === "on" ? "does not inherit keys but gets its own" : "keeps the keys"}`, () =>
      Effect.gen(function* () {
        const directory = yield* prepare
        const file = path.join(directory.path, "server.json")
        // On Windows a name in another case is the same variable.
        const own = { ...environment, ...(process.platform === "win32" ? { example_inherited: "own" } : {}) }
        const env = yield* Effect.gen(function* () {
          const mcp = yield* Mcp.Service
          yield* mcp.transform((editor) => editor.set(server, { type: "local", command: program(file), environment }))
          const first = yield* seen(file)
          yield* mcp.transform((editor) =>
            editor.set(server, { type: "local", command: program(`${file}.own`), environment: own }),
          )
          return { first, own: yield* seen(`${file}.own`) }
        }).pipe(Effect.provide(start(directory.path, state)))
        expect(env.first).toMatchObject(environment)
        expect(env.first.EXAMPLE_INHERITED).toBe(state === "on" ? undefined : "secret")
        if (process.platform === "win32")
          expect(Object.entries(env.own).find(([name]) => name.toUpperCase() === "EXAMPLE_INHERITED")?.[1]).toBe("own")
      }).pipe(Effect.scoped),
    )

    it.live(`a terminal ${state === "on" ? "starts without" : "keeps"} the keys`, () =>
      Effect.gen(function* () {
        const directory = yield* prepare
        const file = path.join(directory.path, "terminal.json")
        const [command, ...args] = program(file)
        const env = yield* Effect.gen(function* () {
          const pty = yield* Pty.Service
          yield* pty.create({ command, args, env: environment })
          return yield* seen(file)
        }).pipe(Effect.provide(start(directory.path, state)))
        // The terminal library cannot leave out a variable of this process, so a removed one is empty.
        const kept = state === "on" ? "" : "secret"
        expect([env.EXAMPLE_SECRET, env.EXAMPLE_INHERITED, env.EXAMPLE_OTHER]).toEqual([kept, kept, "visible"])
        expect(env.CLEANED_FOR).toBe(state === "on" ? "terminal" : undefined)
        if (process.platform === "win32") expect(env.OS).toBe(state === "on" ? "" : "Windows_NT")
      }).pipe(Effect.scoped),
    )

    it.live(`a shell command ${state === "on" ? "starts without" : "keeps"} the keys`, () =>
      Effect.gen(function* () {
        const directory = yield* prepare
        const run = Effect.fnUntraced(function* (name: string, metadata: Record<string, unknown>) {
          const file = path.join(directory.path, `${name}.json`)
          const info = yield* (yield* Shell.Service).create(
            { ...command(directory.path, file), metadata },
            // What a hook adds is cleaned as well.
            (invocation) => Effect.sync(() => void (invocation.env.EXAMPLE_SECRET = "secret")),
          )
          expect((yield* (yield* Shell.Service).wait(info.id)).exit).toBe(0)
          return yield* seen(file)
        })
        const env = yield* Effect.gen(function* () {
          yield* (yield* SessionEnvironment.Service).set(session, {
            ...process.env,
            EXAMPLE_INHERITED: "sent",
            EXAMPLE_OTHER: "sent",
          } as Record<string, string>)
          return [yield* run("server", {}), yield* run("session", { sessionID: session })] as const
        }).pipe(Effect.provide(start(directory.path, state)))
        const on = state === "on"
        expect(env.map((item) => [item.EXAMPLE_INHERITED, item.EXAMPLE_SECRET, item.EXAMPLE_OTHER])).toEqual([
          [on ? undefined : "secret", on ? undefined : "secret", undefined],
          [on ? undefined : "sent", on ? undefined : "secret", "sent"],
        ])
        expect(env.map((item) => item.CLEANED_FOR)).toEqual(on ? ["shell", "shell"] : [undefined, undefined])
      }).pipe(Effect.scoped),
    )
  }

  /** A formatter that shows what it sees and then changes the file, and one that is asked whether it can format. */
  const format = Effect.fnUntraced(function* (directory: string, state: State) {
    const at = (name: string) => path.join(directory, name)
    writeFileSync(at("text.example"), "text")
    writeFileSync(at("show.cjs"), `require("node:fs").writeFileSync(process.argv[2], JSON.stringify(process.env))`)
    mkdirSync(at("bin"))
    const windows = process.platform === "win32"
    const tool = at(windows ? "bin/air.cmd" : "bin/air")
    const line = `"${process.execPath}" "${at("show.cjs")}" "${at("probe.json")}"`
    writeFileSync(tool, windows ? `@${line}\r\n` : `#!/bin/sh\n${line}\n`)
    if (!windows) chmodSync(tool, 0o755)
    const searched = process.env.PATH
    yield* Effect.acquireRelease(
      Effect.sync(() => void (process.env.PATH = at("bin") + path.delimiter + searched)),
      () => Effect.sync(() => void (process.env.PATH = searched)),
    )
    return yield* Effect.gen(function* () {
      const formatter = yield* Formatter.Service
      const command = [process.execPath, at("show.cjs"), at("formatter.json"), "$FILE"]
      yield* formatter.transform((editor) =>
        editor.set({
          name: "example",
          extensions: [".example"],
          environment: { EXAMPLE_SECRET: "own" },
          enabled: Effect.succeed(command),
        }),
      )
      const done = yield* formatter.file({ absolute: at("text.example"), environment: { local: true } } as never)
      const processes = yield* AppProcess.Service
      const all = builtIns({
        directory,
        worktree: directory,
        bin: at("bin"),
        processes,
        lean: yield* Lean.Service,
        fs: {} as never,
        npm: {} as never,
      })
      expect(yield* all.find((item) => item.name === "air")!.enabled).toBe(false)
      return { done, formatter: at("formatter.json"), probe: at("probe.json") }
    }).pipe(Effect.provide(start(directory, state)))
  })

  for (const state of ["on", "off"] as const)
    it.live(`a formatter ${state === "on" ? "starts without the keys but gets its own" : "keeps the keys"}`, () =>
      Effect.gen(function* () {
        const directory = yield* prepare
        const result = yield* format(directory.path, state)
        expect(result.done).toBe(true)
        const formatter = yield* seen(result.formatter)
        const probe = yield* seen(result.probe)
        const kept = state === "on" ? undefined : "secret"
        expect([formatter.EXAMPLE_INHERITED, formatter.EXAMPLE_SECRET]).toEqual([kept, "own"])
        expect(probe.EXAMPLE_INHERITED).toBe(kept)
      }).pipe(Effect.scoped),
    )

  for (const state of ["broken", "unreadable"] as const)
    it.live(`a formatter is skipped and the edit stays when the removal is ${state}`, () =>
      Effect.gen(function* () {
        const directory = yield* prepare
        const result = yield* format(directory.path, state)
        expect(result.done).toBe(false)
        expect([existsSync(result.formatter), existsSync(result.probe)]).toEqual([false, false])
      }).pipe(Effect.scoped),
    )

  const failures = {
    broken: "the key removal failed",
    missing: "the key removal could not start",
    unreadable: "/config/vaxon.jsonc cannot be read",
  }
  for (const [state, reason] of Object.entries(failures) as [keyof typeof failures, string][])
    it.live(`a shell command and a check do not start when the removal is ${state}, and say why`, () =>
      Effect.gen(function* () {
        const directory = yield* prepare
        const file = path.join(directory.path, "started.json")
        yield* Effect.gen(function* () {
          const input = { ...command(directory.path, file), metadata: { sessionID: session } }
          const refused = yield* (yield* Shell.Service).create(input).pipe(Effect.flip)
          const check = yield* (yield* Lean.Service).environment("check", { ...process.env }).pipe(Effect.flip)
          for (const error of [refused, check]) {
            expect(error.message).toContain("lean.keys.enabled")
            expect(error.message).toContain(reason)
            expect(error.message).not.toContain("secret")
          }
        }).pipe(Effect.provide(start(directory.path, state)))
        expect(existsSync(file)).toBe(false)
      }).pipe(Effect.scoped),
    )

  for (const state of ["broken", "missing", "unreadable"] as const)
    it.live(`neither starts when the removal is ${state}, and both say why`, () =>
      Effect.gen(function* () {
        const directory = yield* prepare
        const file = path.join(directory.path, "started.json")
        const [command, ...args] = program(file)
        yield* Effect.gen(function* () {
          const pty = yield* Pty.Service
          const error = yield* pty.create({ command, args, env: environment }).pipe(Effect.flip)
          expect(error.message).toContain("lean.keys.enabled")
          const mcp = yield* Mcp.Service
          yield* mcp.transform((editor) => editor.set(server, { type: "local", command: program(file), environment }))
          const failed = Effect.gen(function* () {
            const found = (yield* mcp.servers()).find((item) => item.name === server)
            return found?.status.status === "failed" ? found.status.error : undefined
          })
          let reason: string | undefined
          while (!(reason = yield* failed)) yield* Effect.sleep("20 millis")
          expect(reason).toContain("lean.keys.enabled")
        }).pipe(Effect.provide(start(directory.path, state)))
        expect(existsSync(file)).toBe(false)
      }).pipe(Effect.scoped),
    )
})

describe("changes to several files", () => {
  const meter = (percent: number) => ({ percent, limited: false, resetsAt: 1 })
  const context = {
    ...toolIdentity,
    sessionID: "ses_example",
    id: "call_example",
    progress: () => Effect.void,
    tool: {},
  } as never

  const usage = {
    workspace: { id: "example", usageURL: "https://example.com" },
    go: { rolling: meter(25), weekly: meter(50), monthly: { ...meter(90), limited: true } },
    budgets: [],
  }

  const setup = Effect.fnUntraced(function* (options: {
    readonly allowed: boolean
    readonly broken?: string
    readonly usage?: Effect.Effect<unknown, unknown>
    readonly models?: readonly string[]
  }) {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (folder) => Effect.promise(() => folder[Symbol.asyncDispose]()),
    )
    const file = (name: string) => path.join(directory.path, name)
    writeFileSync(file("one.txt"), "one\n")
    writeFileSync(file("two.txt"), "two\n")
    const asked: Permission.AssertInput[] = []
    const layer = AppNodeBuilder.build(LayerNode.group([FileMutation.node, FileWrite.node, UsageLimits.node]), [
      Location.node.replace(
        Layer.succeed(
          Location.Service,
          Location.Service.of(location({ directory: AbsolutePath.make(directory.path) })),
        ),
      ),
      UsageLimits.node.replace(
        Layer.mock(UsageLimits.Service, {
          get: () => (options.usage ?? Effect.succeed(usage)) as never,
        }),
      ),
      Formatter.node.replace(
        Layer.mock(Formatter.Service, {
          file: (target) =>
            target.absolute.endsWith(options.broken ?? "none") ? Effect.die("disk is full") : Effect.succeed(false),
        }),
      ),
      Permission.node.replace(
        permissionLayer({
          assert: (input) =>
            Effect.sync(() => void asked.push(input)).pipe(
              Effect.andThen(
                options.allowed
                  ? Effect.void
                  : Effect.fail(
                      new Permission.BlockedError({ rules: [], permission: input.action, resources: input.resources }),
                    ),
              ),
            ),
        }),
      ),
    ])
    // Only what the host asks the engine for: the models that can be used, all of them with a price.
    const ctx = options.models && {
      model: {
        list: () => Effect.succeed({ data: options.models!.map((providerID) => ({ providerID, cost: [{}] })) }),
      },
    }
    const host = yield* LeanPlugin.host(ctx as never).pipe(Effect.provide(layer))
    const texts = () => [readFileSync(file("one.txt"), "utf8"), readFileSync(file("two.txt"), "utf8")]
    return { host, asked, texts }
  })
  const upper = (texts: ReadonlyMap<string, string>) =>
    Effect.succeed(new Map([...texts].map(([name, text]) => [name, text.toUpperCase()])))

  it.live("are approved once with the whole diff and written together", () =>
    Effect.gen(function* () {
      const { host, asked, texts } = yield* setup({ allowed: true })
      const changes = yield* host.changeFiles(["one.txt", "two.txt"], context, upper)
      expect(texts()).toEqual(["ONE\n", "TWO\n"])
      expect(changes).toMatchObject([
        { path: "one.txt", additions: 1, deletions: 1 },
        { path: "two.txt", additions: 1, deletions: 1 },
      ])
      expect(asked).toHaveLength(1)
      expect(asked[0]).toMatchObject({ action: "edit", resources: ["one.txt", "two.txt"] })
      expect(JSON.stringify(asked[0]!.metadata)).toContain("+TWO")
      expect((yield* host.allowances()).map((item) => item.used)).toEqual([0.25, 0.5, 1])
    }).pipe(Effect.scoped),
  )

  for (const [name, options] of [
    ["the user refuses", { allowed: false }],
    ["the second file cannot be written", { allowed: true, broken: "two.txt" }],
  ] as const)
    it.live(`change nothing when ${name}`, () =>
      Effect.gen(function* () {
        const { host, texts } = yield* setup(options)
        const exit = yield* host.changeFiles(["one.txt", "two.txt"], context, upper).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        expect(texts()).toEqual(["one\n", "two\n"])
      }).pipe(Effect.scoped),
    )

  const unreadable = Effect.fail(new UsageLimits.UnavailableError({ message: "no usage" }))
  const goEntry = [{ providerID: "opencode-go", window: "rolling", used: 0 }]
  for (const [name, options, expected] of [
    ["cannot be read", { usage: unreadable, models: ["opencode-go"] }, goEntry],
    ["is not there at all", { usage: Effect.succeed(undefined), models: ["opencode-go", "other"] }, goEntry],
    ["is read without Go", { usage: Effect.succeed({ ...usage, go: undefined }), models: ["opencode-go"] }, []],
    ["cannot be read and there are no Go models", { usage: unreadable, models: ["other"] }, []],
  ] as const)
    it.live(`of OpenCode Go when the usage ${name}`, () =>
      Effect.gen(function* () {
        const { host } = yield* setup({ allowed: true, ...options })
        expect(yield* host.allowances()).toEqual([...expected] as never)
      }).pipe(Effect.scoped),
    )
})
