// Shared set-up of the tool-shell*.test.ts files.
import fs from "fs/promises"
import os from "os"
import path from "path"
import { expect } from "bun:test"
import { Deferred, Duration, Effect, Exit, Fiber, Layer, Queue, Schedule, Schema, Stream } from "effect"
import { Tool } from "@vaxon/codemode"
import { Money } from "@vaxon/schema/money"
import { AppNodeBuilder } from "@vaxon/core/effect/app-node-builder"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { makeGlobalNode, makeLocationNode } from "@vaxon/util/effect/app-node"
import { filesystem } from "@vaxon/util/effect/app-node-platform"
import { Database } from "@vaxon/core/database/database"
import { Bus } from "@vaxon/core/bus"
import { CodeModeJob } from "@vaxon/core/codemode/job"
import { CodeModeTool } from "@vaxon/core/codemode/tool"
import { Config } from "@vaxon/core/config"
import { Environment } from "@vaxon/core/environment/index"
import { FSUtil } from "@vaxon/util/fs-util"
import { Global } from "@vaxon/util/global"
import { Location } from "@vaxon/core/location"
import { FileAccess } from "@vaxon/core/file-access"
import { Flag } from "@vaxon/core/flag"
import { LocationServiceMap } from "@vaxon/core/location-service-map"
import { Model } from "@vaxon/core/model"
import { Provider } from "@vaxon/core/provider"
import { AbsolutePath } from "@vaxon/core/schema"
import { Agent } from "@vaxon/core/agent"
import { Job } from "@vaxon/core/job"
import { Session } from "@vaxon/core/session"
import { SessionEvent } from "@vaxon/core/session/event"
import { SessionExecution } from "@vaxon/core/session/execution"
import { SessionMessage } from "@vaxon/core/session/message"
import { SessionStore } from "@vaxon/core/session/store"
import { Permission } from "@vaxon/core/permission"
import { PermissionSaved } from "@vaxon/core/permission/saved"
import { Plugin } from "@vaxon/core/plugin"
import { PluginSupervisor } from "@vaxon/core/plugin/supervisor"
import { RipgrepBinary } from "@vaxon/core/ripgrep/binary"
import { Shell } from "@vaxon/core/shell"
import { ShellSelect } from "@vaxon/core/shell/select"
import { ID } from "@vaxon/schema/shell"
import { ShellTool } from "@vaxon/core/tool/plugin/shell"
import { Service, durablePhases, node } from "@vaxon/core/tool"
import type { Context, Info, Interface } from "@vaxon/core/tool"
import { PersistentPty } from "@vaxon/core/persistent-pty"
import { disabledPersistentPtyLayer } from "./persistent-pty"
import { fakeDaemon } from "./persistent-pty-daemon"
import { withTempDir } from "./tmpdir"
import { tempGlobalLayer } from "./global"
import { offlineModels } from "./models"
import { testEffect } from "../lib/effect"
import { permissionLayer } from "../lib/permission"
import { toolIdentity, executeTool, registerToolPlugin } from "../lib/tool"

export const sessionID = Session.ID.make("ses_shell_tool_test")
export const sessionModel = Model.Ref.make({ id: Model.ID.make("test"), providerID: Provider.ID.make("test") })
export const assertions: Permission.AssertInput[] = []
// An object, because a test file cannot assign to an imported variable.
export const permissionHooks: {
  deny: string | undefined
  after: (input: Permission.AssertInput) => Effect.Effect<void>
} = { deny: undefined, after: () => Effect.void }

export const permission = permissionLayer({
  assert: (input) =>
    Effect.sync(() => assertions.push(input)).pipe(
      Effect.andThen(Effect.suspend(() => permissionHooks.after(input))),
      Effect.andThen(
        input.action === permissionHooks.deny
          ? Effect.fail(
              new Permission.BlockedError({
                rules: [],
                permission: input.action,
                resources: input.resources,
              }),
            )
          : Effect.void,
      ),
    ),
})

export const reset = () => {
  assertions.length = 0
  permissionHooks.deny = undefined
  permissionHooks.after = () => Effect.void
}

const executionNode = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.effect(
    SessionExecution.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const complete = Effect.fn("ShellTest.complete")(function* (id: Session.ID) {
        const session = yield* store.get(id)
        if (!session) return
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID: id,
          assistantMessageID,
          agent: session.agent ?? Agent.ID.make("code"),
          model: sessionModel,
          started: 0,
        })
        yield* bus.publish(SessionEvent.Text.Started, {
          sessionID: id,
          assistantMessageID,
          ordinal: 0,
        })
        yield* bus.publish(SessionEvent.Text.Ended, {
          sessionID: id,
          assistantMessageID,
          ordinal: 0,
          text: "ok",
        })
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID: id,
          assistantMessageID,
          finish: "stop",
          cost: Money.USD.zero,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        })
      })
      return SessionExecution.Service.of({
        active: Effect.succeed(new Set()),
        isActive: () => Effect.succeed(false),
        resume: complete,
        wake: () => Effect.void,
        poke: () => Effect.void,
        interrupt: () => Effect.succeed(false),
        awaitIdle: (id) => complete(id).pipe(Effect.exit, Effect.asVoid),
      })
    }),
  ),
  deps: [Bus.node, SessionStore.node],
})

export const shellPluginSupervisor = makeLocationNode({
  name: "test/shell-plugins",
  layer: Layer.effectDiscard(registerToolPlugin(ShellTool.Plugin)),
  deps: [
    Agent.node,
    Config.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    Permission.node,
    Session.node,
    Job.node,
    Location.node,
    Shell.node,
    RipgrepBinary.node,
    Shell.daemonNode,
    ShellSelect.node,
    Bus.node,
    node,
  ],
})

export const nodes = LayerNode.group([
  PersistentPty.node,
  Shell.daemonNode,
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
  filesystem,
  FSUtil.node,
  Global.node,
])
// Stands in for the rg the search tools resolve, so no command downloads one.
export const ripgrepDirectory = path.join(os.tmpdir(), "vaxon-shell-test-ripgrep")
export const ripgrep = RipgrepBinary.node.replace(
  Layer.succeed(
    RipgrepBinary.Service,
    RipgrepBinary.Service.of({
      filepath: Effect.succeed(path.join(ripgrepDirectory, "rg")),
      installed: Effect.succeed(path.join(ripgrepDirectory, "rg")),
    }),
  ),
)
const daemonReplacements = [
  SessionExecution.node.replace(executionNode),
  ripgrep,
  Permission.node.replace(permission),
  Global.node.replace(tempGlobalLayer),
  offlineModels,
] satisfies LayerNode.Replacements
// Most suites spawn commands from the server, so CI starts no daemon for them; `parity` runs a subset on both.
export const replacements = [
  ...daemonReplacements,
  PersistentPty.node.replace(disabledPersistentPtyLayer),
] satisfies LayerNode.Replacements
export const noFlagOverrides = Layer.succeed(Flag.Overrides, undefined)
export const productionIt = testEffect(AppNodeBuilder.build(nodes, replacements).pipe(Layer.provide(noFlagOverrides)))
const shellLayer = AppNodeBuilder.build(nodes, [...replacements, PluginSupervisor.node.replace(shellPluginSupervisor)])
export const it = testEffect(shellLayer.pipe(Layer.provideMerge(noFlagOverrides)))
export const codeModeIt = testEffect(shellLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "full_codemode"))))
// On the real process daemon (when its binary is compatible; otherwise this falls back to spawning).
const daemonIt = testEffect(
  AppNodeBuilder.build(nodes, [...daemonReplacements, PluginSupervisor.node.replace(shellPluginSupervisor)]).pipe(
    Layer.provide(noFlagOverrides),
  ),
)
export const parity = {
  live: (name: string, body: Parameters<typeof it.live>[1], options?: Parameters<typeof it.live>[2]) => {
    it.live(`${name} (spawned)`, body, options)
    daemonIt.live(`${name} (daemon)`, body, options)
  },
}
// On an in-process fake daemon, so daemon-only behavior is covered without the real binary.
export let fake: Effect.Success<ReturnType<typeof fakeDaemon>> | undefined
const fakeDaemonLayer = AppNodeBuilder.build(nodes, [
  ...daemonReplacements,
  PluginSupervisor.node.replace(shellPluginSupervisor),
  PersistentPty.node.replace(
    makeGlobalNode({
      service: PersistentPty.Service,
      layer: Layer.unwrap(
        fakeDaemon().pipe(
          Effect.map((daemon) => {
            fake = daemon
            return PersistentPty.layerWith(daemon.options)
          }),
        ),
      ),
      deps: [Bus.node, Global.node],
    }),
  ),
])
export const fakeDaemonIt = testEffect(fakeDaemonLayer.pipe(Layer.provide(noFlagOverrides)))
export const permissionIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([nodes, PermissionSaved.node]), [
    SessionExecution.node.replace(executionNode),
    Global.node.replace(tempGlobalLayer),
    PluginSupervisor.node.replace(shellPluginSupervisor),
    PersistentPty.node.replace(disabledPersistentPtyLayer),
    ripgrep,
    offlineModels,
  ]).pipe(Layer.provide(noFlagOverrides)),
)

export const call = (input: typeof ShellTool.Input.Type & { persistent?: boolean }, id = "call-shell") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "shell", input },
})

export const isWindows = process.platform === "win32"

export const cwdCommand = isWindows ? "(Get-Location).Path; Start-Sleep -Milliseconds 100" : "pwd"
export const helloCommand = isWindows ? "[Console]::Out.Write('hello'); Start-Sleep -Milliseconds 100" : "printf hello"
export const stderrCommand = isWindows
  ? "[Console]::Error.Write('stderr only'); Start-Sleep -Milliseconds 100"
  : "printf 'stderr only' >&2"
export const mixedOutputCommand = isWindows
  ? "[Console]::Out.Write('stdout'); Start-Sleep -Milliseconds 50; [Console]::Error.Write('stderr'); Start-Sleep -Milliseconds 100"
  : "printf stdout; sleep 0.05; printf stderr >&2"
export const idleCommand = isWindows ? "Start-Sleep -Seconds 60" : "sleep 60"
// Another machine: its command starts there and no next server takes it over, even while the daemon hands off.
export const remoteEnvironment = () => {
  const memory = Environment.makeMemoryDriver()
  const spawnToFile: NonNullable<Environment.Driver["spawnToFile"]> = () =>
    Effect.gen(function* () {
      const exit = yield* Deferred.make<Environment.SpawnedFileExit>()
      return {
        pid: 1,
        exit: Deferred.await(exit),
        kill: (options) =>
          Deferred.succeed(exit, { code: null, signal: options?.killSignal ?? "SIGTERM" }).pipe(Effect.asVoid),
      }
    })
  return Environment.make(
    Environment.ID.make("remote-handoff"),
    { ...memory, spawnToFile },
    {
      local: false,
      path: path.posix,
      shell: "sh",
    },
  )
}
export const startingCommand = isWindows
  ? "[Console]::Out.Write('server starting'); Start-Sleep -Seconds 60"
  : "printf 'server starting'; sleep 60"
// A timeout kills the process group with SIGTERM, which the result reports as 128 + 15 and its name.
export const timedOutExit = isWindows ? ".+" : "143 \\(SIGTERM\\)"
export const bodyExitCommand = isWindows
  ? "[Console]::Out.Write('body'); Start-Sleep -Milliseconds 100; exit 7"
  : "printf body && exit 7"
export const overflowCommand = (bytes: number) =>
  isWindows
    ? `[Console]::Out.Write('output-start' + ('x' * ${bytes}) + 'output-end'); Start-Sleep -Milliseconds 100`
    : `printf output-start; head -c ${bytes} /dev/zero | tr '\\0' 'x'; printf output-end`
export const lineOverflowCommand = isWindows
  ? "[Console]::Out.Write('one' + [Environment]::NewLine + 'two' + [Environment]::NewLine + 'three')"
  : "printf 'one\\ntwo\\nthree'"
// Streams a file's exact bytes, so tests control line lengths and UTF-8 boundaries on every platform.
export const catCommand = (file: string) =>
  isWindows
    ? `$bytes = [IO.File]::ReadAllBytes('${file}'); $out = [Console]::OpenStandardOutput(); $out.Write($bytes, 0, $bytes.Length); $out.Flush()`
    : `cat '${file}'`
export const writePayload = (dir: string, name: string, payload: string) =>
  Effect.promise(() => Bun.write(path.join(dir, name), payload)).pipe(Effect.as(catCommand(path.join(dir, name))))
export const progressOverflowCommand = (bytes: number, release: string) =>
  isWindows
    ? `[Console]::Out.Write(('x' * ${bytes})); while (!(Test-Path -LiteralPath '${release}')) { Start-Sleep -Milliseconds 50 }`
    : `head -c ${bytes} /dev/zero | tr '\\0' 'x'; while [ ! -e '${release}' ]; do sleep 0.05; done`

export const withSession = <A, E, R>(directory: string, body: (registry: Interface) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory) })
    yield* sessions.create({
      id: sessionID,
      title: "shell test",
      location,
      model: sessionModel,
    })
    const locations = yield* LocationServiceMap.Service
    const locationLayer = locations.get(location)
    return yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      yield* plugins.awaitActivation
      const registry = yield* Service
      return yield* body(registry)
    }).pipe(Effect.provide(locationLayer), Effect.ensuring(locations.invalidate(location)))
  })

// Runs a full Code Mode script as a job, as a session drain does, so the script's own timeout and background apply.
export const runScript = (
  registry: Interface,
  id: string,
  input: { code: string; timeout?: number; background?: boolean },
) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const jobs = yield* CodeModeJob.make(yield* Job.Service, sessions.synthetic, yield* Effect.scope)
    return yield* executeTool(
      registry,
      { sessionID, ...toolIdentity, call: { type: "tool-call", id, name: "execute", input } },
      { mode: { full: true, agents: false }, services: yield* CodeModeTool.services },
    ).pipe(Effect.provideService(CodeModeJob.Current, jobs))
  })

// A script can move to the background before its shell has started, so wait for the command to be running.
export const runningShell = (command: string) =>
  Shell.Service.use((shell) => shell.list()).pipe(
    Effect.map((list) => list.find((info) => info.command === command)),
    Effect.repeat({ until: (info) => info !== undefined, schedule: Schedule.spaced("20 millis") }),
    Effect.map((info) => info!),
  )

// Completes more unretained shells than the exited cap keeps, so any shell no longer retained is evicted.
export const runQuietShells = (shell: Shell.Interface) =>
  Effect.forEach(
    Array.from({ length: 26 }),
    () =>
      Effect.gen(function* () {
        const info = yield* shell.create({ command: isWindows ? "[Console]::Out.Write('x')" : "printf x", timeout: 0 })
        yield* shell.wait(info.id)
      }),
    { concurrency: 4, discard: true },
  )

// The shell's own durable Code Mode spec over a fresh runtime, so a test holds the program and suspends it itself.
export const durableShell = (
  info: Info,
  context: Context,
  counters: { starts: number; cancels: number; started: Deferred.Deferred<string> },
) => {
  const durable = durablePhases(info.execute)
  if (durable === undefined) throw new Error("shell is not registered as a durable tool")
  return Tool.make({
    description: info.description,
    input: ShellTool.Input,
    output: Schema.Json,
    execute: Tool.durable({
      start: (input) =>
        Effect.gen(function* () {
          counters.starts += 1
          const data = yield* durable.start(input, context)
          yield* Deferred.succeed(counters.started, (data as { shellID: string }).shellID)
          return data
        }),
      wait: (data) => durable.wait(data, context).pipe(Effect.map((result) => result.output)),
      cancel: (data) =>
        Effect.sync(() => void (counters.cancels += 1)).pipe(Effect.andThen(durable.cancel(data, context))),
    }),
  })
}

export const withScanner = <A, E, R>(
  body: (registry: Interface, fixture: { active: string; outside: string }) => Effect.Effect<A, E, R>,
  shell = "sh",
) =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      const fixture = { active: path.join(tmp.path, "active"), outside: path.join(tmp.path, "outside") }
      yield* Effect.promise(() => Promise.all([fs.mkdir(fixture.active), fs.mkdir(fixture.outside)]))
      return yield* withSession(fixture.active, (registry) =>
        Effect.gen(function* () {
          const selection = yield* ShellSelect.Service
          yield* selection.transform((editor) => editor.configure(shell))
          const agents = yield* Agent.Service
          yield* agents.transform((editor) =>
            editor.update(toolIdentity.agent, (agent) => {
              agent.permissions = []
            }),
          )
          return yield* body(registry, fixture)
        }),
      )
    }),
  )

// The timeout catches a hung permission flow, not slowness: PowerShell commands on loaded Windows runners have exceeded 5s.
export const runPermissionCommand = (
  registry: Interface,
  command: string,
  marker: string,
  replies: ReadonlyArray<Permission.Reply>,
) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    const bus = yield* Bus.Service
    const queue = yield* Queue.unbounded<Permission.Request>()
    yield* bus.subscribe(Permission.Event.Asked).pipe(
      Stream.runForEach((event) => Queue.offer(queue, event.data)),
      Effect.forkScoped({ startImmediately: true }),
    )
    const execution = yield* executeTool(registry, call({ command }, `call-${Permission.ID.create()}`)).pipe(
      Effect.forkScoped,
    )
    const requests = yield* Effect.forEach(replies, (reply) =>
      Effect.gen(function* () {
        const request = yield* Queue.take(queue)
        expect(yield* permission.forSession(sessionID)).toEqual([request])
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
        yield* permission.reply({ requestID: request.id, reply })
        return request
      }),
    )
    const exit = yield* Fiber.await(execution)
    expect(yield* permission.list()).toEqual([])
    expect(yield* Queue.size(queue)).toBe(0)
    return { exit, requests }
  }).pipe(Effect.scoped, Effect.timeout(Duration.seconds(15)))

export function evicted(shell: Shell.Interface, id: ID) {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 1_000; attempt++) {
      if (Exit.isFailure(yield* shell.get(id).pipe(Effect.exit))) return
      yield* Effect.promise(() => Bun.sleep(5))
    }
    throw new Error(`shell ${id} was never evicted`)
  })
}
