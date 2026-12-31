import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Fiber, Queue, Schedule, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Bus } from "@vaxon/core/bus"
import { CodeModeAgents } from "@vaxon/core/codemode/agents"
import { Automation } from "@vaxon/schema/automation"
import { Job } from "@vaxon/core/job"
import { Session } from "@vaxon/core/session"
import { SessionEvent } from "@vaxon/core/session/event"
import { Permission } from "@vaxon/core/permission"
import { Shell } from "@vaxon/core/shell"
import { ID } from "@vaxon/schema/shell"
import type { Interface, Metadata } from "@vaxon/core/tool"
import { PluginHooks } from "@vaxon/core/plugin/hooks"
import { withTempDir } from "./fixture/tmpdir"
import { toolIdentity, executeTool } from "./lib/tool"
import {
  sessionID,
  reset,
  it,
  parity,
  call,
  isWindows,
  helloCommand,
  idleCommand,
  lineOverflowCommand,
  progressOverflowCommand,
  withSession,
  runQuietShells,
  evicted,
} from "./fixture/tool-shell"

describe("ShellTool", () => {
  it.live("moves a foreground timeout to the background and delivers its original process result once", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const notices = yield* Queue.unbounded<unknown>()
          yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runForEach((event) => Queue.offer(notices, event.data.item.payload)),
            Effect.forkScoped({ startImmediately: true }),
          )
          const result = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(6, "release"), timeout: 10 }, "call-auto-background"),
          )
          const id = ID.make(String(result.metadata?.shellID))
          const shell = yield* Shell.Service
          const info = yield* shell.get(id)
          expect(result.status).toBe("completed")
          expect(info.pid).toBeGreaterThan(0)
          expect(result.metadata).toMatchObject({
            status: "running",
            shellID: id,
            pid: info.pid,
            truncated: false,
          })
          expect(result.output).toEqual({
            shellID: id,
            pid: info.pid,
            truncated: false,
            fullOutputPath: info.file,
            exitCode: null,
            output: expect.any(String),
            wallTimeSeconds: expect.any(Number),
          })
          expect(result.output.wallTimeSeconds).toBeGreaterThanOrEqual(0.01)
          expect(result.metadata).not.toHaveProperty("timeout")
          expect(result.content?.[0]).toEqual({
            type: "text",
            text: `Command moved to the background (shell ID: ${id}).\nPID: ${info.pid}\nOutput is streaming to: ${info.file}\n\nThe command did not finish within its timeout of 0.01 seconds and was moved to the background. Do not start another copy while it is running.`,
          })
          expect(info.status).toBe("running")
          expect((yield* shell.list()).map((item) => item.id)).toEqual([id])

          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          const finished = yield* shell.wait(id)
          expect(finished).toMatchObject({
            status: "exited",
            exit: 0,
            pid: info.pid,
          })
          expect(yield* Queue.take(notices)).toMatchObject({
            text: expect.stringContaining("xxxxxx"),
            metadata: {
              source: "shell",
              shellID: id,
              state: "completed",
              exit: 0,
            },
          })
          expect(yield* Queue.size(notices)).toBe(0)
          expect(yield* shell.list()).toEqual([])
        }),
      )
    }),
  )

  it.live("returns a fast foreground result directly", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(registry, call({ command: helloCommand, timeout: 10_000 }))
          expect(result.metadata).toMatchObject({ status: "completed", exit: 0 })
          expect(result.content).toEqual([{ type: "text", text: "hello" }])
          const jobs = yield* Job.Service
          expect(yield* jobs.runningBackground).toEqual([])
        }),
      )
    }),
  )

  it.live("preserves a timeout-promoted command's eventual failure", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const result = yield* executeTool(
            registry,
            call({ command: `${progressOverflowCommand(0, "release")}; exit 7`, timeout: 10 }),
          )
          const id = ID.make(String(result.metadata?.shellID))
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          const shell = yield* Shell.Service
          expect(yield* shell.wait(id)).toMatchObject({ status: "exited", exit: 7 })
          expect((yield* Fiber.join(admitted)).valueOrUndefined?.data.item.payload).toMatchObject({
            text: expect.stringContaining("Exit code: 7"),
            metadata: { source: "shell", shellID: id, state: "completed", exit: 7 },
          })
        }),
      )
    }),
  )

  it.live("caps a foreground shell timeout at 10 minutes", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          const timeouts: number[] = []
          yield* hooks.register("shell", "create.before", (event) =>
            Effect.sync(() => void timeouts.push(event.timeout)),
          )
          yield* executeTool(registry, call({ command: "echo ok", timeout: 3_600_000 }))
          expect(timeouts).toEqual([600_000])
        }),
      )
    }),
  )

  it.effect("treats a foreground timeout of zero as the default timeout", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const running = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(0, "release"), timeout: 0 }, "call-zero-timeout"),
          ).pipe(Effect.forkScoped({ startImmediately: true }))
          // The wait starts only after the command spawns, so keep advancing the clock until the call returns.
          const result = yield* Fiber.join(running).pipe(
            Effect.raceFirst(
              Effect.forever(Effect.promise(() => Bun.sleep(20)).pipe(Effect.andThen(TestClock.adjust("2 minutes")))),
            ),
          )
          expect(result.content?.[0]).toMatchObject({
            type: "text",
            text: expect.stringContaining("did not finish within its timeout of 120 seconds"),
          })
          const id = ID.make(String(result.metadata?.shellID))
          const shell = yield* Shell.Service
          expect((yield* shell.get(id)).status).toBe("running")
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          expect(yield* shell.wait(id)).toMatchObject({ status: "exited", exit: 0 })
        }),
      )
    }),
  )

  it.live("still cancels a timeout-promoted shell through its existing job handle", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(0, "release"), timeout: 10 }),
          )
          const id = ID.make(String(result.metadata?.shellID))
          const shell = yield* Shell.Service
          expect((yield* shell.get(id)).status).toBe("running")
          const jobs = yield* Job.Service
          expect(yield* jobs.cancel(id)).toMatchObject({ id, status: "cancelled" })
          // Cancelling stops the command and keeps it, output file included.
          expect((yield* shell.wait(id)).status).toBe("killed")
          expect(yield* shell.list()).toEqual([])
        }),
      )
    }),
  )

  it.live("releases a foreground call's shell once the call reads its result", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const updates: Metadata[] = []
          yield* executeTool(registry, {
            ...call({ command: isWindows ? "[Console]::Out.Write('x')" : "printf x" }, "call-foreground-release"),
            progress: (update) => Effect.sync(() => updates.push(update)),
          })
          const id = ID.make(String(updates[0]?.shellID))
          yield* runQuietShells(shell)
          expect(yield* shell.get(id).pipe(Effect.flip)).toBeInstanceOf(Shell.NotFoundError)
        }),
      )
    }),
  )

  it.live("releases a background call's shell once its notice is sent", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const shell = yield* Shell.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const result = yield* executeTool(
            registry,
            call(
              { command: isWindows ? "[Console]::Out.Write('x')" : "printf x", background: true },
              "call-background-release",
            ),
          )
          const id = ID.make(String(result.metadata?.shellID))
          expect((yield* Fiber.join(admitted))._tag).toBe("Some")
          // The release follows the notice, so a later batch of completions may be the one that evicts it.
          yield* runQuietShells(shell).pipe(
            Effect.andThen(shell.get(id)),
            Effect.flip,
            Effect.retry({ times: 20 }),
            Effect.flatMap((error) => (error instanceof Shell.NotFoundError ? Effect.void : Effect.fail(error))),
          )
        }),
      )
    }),
  )

  it.live("releases a cancelled background job's shell, so eviction still bounds retained shells", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const jobs = yield* Job.Service
          const shell = yield* Shell.Service
          const quiet = isWindows ? "[Console]::Out.Write('x')" : "printf x"
          const result = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(0, "release"), background: true }, "call-cancelled-retain"),
          )
          const cancelled = ID.make(String(result.metadata?.shellID))
          yield* jobs.cancel(cancelled)
          expect((yield* shell.wait(cancelled)).status).toBe("killed")
          // The tool's shells are retained, but this job's shell was released when it was cancelled, so newer
          // unretained completions take it past the cap.
          yield* Effect.forEach(
            Array.from({ length: 26 }),
            () =>
              Effect.gen(function* () {
                const info = yield* shell.create({ command: quiet, timeout: 0 })
                yield* shell.wait(info.id)
              }),
            { concurrency: 4 },
          )
          // Eviction runs after an exit's waiters resolve, so poll for it.
          yield* evicted(shell, cancelled)
        }),
      )
    }),
  )

  it.live("still emits a cancelled notice for non-worker sessions torn down via Job.cancelSession", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const result = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(0, "release"), background: true }),
          )
          const id = ID.make(String(result.metadata?.shellID))
          const jobs = yield* Job.Service
          const shell = yield* Shell.Service
          yield* jobs.cancelSession(sessionID)
          expect((yield* shell.wait(id)).status).toBe("killed")
          const notice = yield* Fiber.join(admitted)
          expect(notice._tag).toBe("Some")
          if (notice._tag !== "Some" || notice.value.data.item.type !== "synthetic") return
          expect(notice.value.data.item.payload.text).toContain("Cancelled")
          expect(notice.value.data.item.payload.metadata).toMatchObject({ shellID: id, state: "cancelled" })
        }),
      )
    }),
  )

  it.live("suppresses background cancel notices for worker sessions torn down via Job.cancelSession", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() => CodeModeAgents.openWorker(sessionID)),
            () => Effect.sync(() => CodeModeAgents.releaseWorker(sessionID)),
          )
          const result = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(0, "release"), background: true }),
          )
          const id = ID.make(String(result.metadata?.shellID))
          const jobs = yield* Job.Service
          const shell = yield* Shell.Service
          const sessions = yield* Session.Service
          yield* jobs.cancelSession(sessionID)
          expect((yield* shell.wait(id)).status).toBe("killed")
          yield* Effect.yieldNow
          yield* Effect.yieldNow
          expect(yield* jobs.pendingBackground).toEqual([])
          expect(yield* sessions.inbox(sessionID)).toEqual([])
        }),
      )
    }),
  )

  // Runs a program the way an automation does: no model, and the automation named on each tool call.
  const runAutomationCode = (registry: Interface, code: string) =>
    Effect.gen(function* () {
      yield* registry.transform((editor) =>
        editor.update("shell", (tool) => {
          tool.options = { ...tool.options, codemode: true }
        }),
      )
      return yield* registry.check({
        code,
        tools: ["shell"],
        bindings: {},
        policy: Permission.Policy.fromRules([{ action: "*", resource: "*", effect: "allow" }]),
        limits: { timeoutMs: 30_000, maxOutputBytes: 32 * 1024 },
        context: {
          sessionID,
          ...toolIdentity,
          progress: () => Effect.void,
          automation: { id: Automation.ID.make("aut_shell_test") },
        },
      })
    })

  it.live("rejects a persistent shell started inside an automation without starting it", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* runAutomationCode(
            registry,
            `try { await tools.shell({ command: ${JSON.stringify(idleCommand)}, persistent: true }); return "finished" }
             catch (error) { return error.message }`,
          )
          expect(result).toMatchObject({ ok: true })
          expect(String(result.ok ? result.value : result.error)).toContain(
            "Persistent shells cannot be started inside automations.",
          )
          const shell = yield* Shell.Service
          expect(yield* shell.list()).toEqual([])
          const jobs = yield* Job.Service
          expect(yield* jobs.backgroundJobs).toEqual([])
        }),
      )
    }),
  )

  it.live("stops an automation's command at its timeout and fails the call", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* runAutomationCode(
            registry,
            `try { await tools.shell({ command: ${JSON.stringify(idleCommand)}, timeout: 50 }); return "finished" }
             catch (error) { return error.message }`,
          )
          expect(result).toMatchObject({
            ok: true,
            value: expect.stringContaining(
              `\`${idleCommand}\` was stopped at its 0.05-second timeout. If it needs longer, pass a larger timeout (or 0 for no timeout).\n\n`,
            ),
          })
          const shell = yield* Shell.Service
          expect(yield* shell.list()).toEqual([])
        }),
      )
    }),
  )

  it.live("keeps an automation's command out of reach of the session's move to the background", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const command = JSON.stringify(progressOverflowCommand(0, "release"))
          const running = yield* runAutomationCode(
            registry,
            `return await tools.shell({ command: ${command}, timeout: 10000 })`,
          ).pipe(Effect.forkScoped({ startImmediately: true }))
          const shell = yield* Shell.Service
          const [started] = yield* shell
            .list()
            .pipe(
              Effect.repeat({ until: (shells) => shells.length > 0, schedule: Schedule.spaced("10 millis") }),
              Effect.timeout("10 seconds"),
            )
          const jobs = yield* Job.Service
          expect(yield* jobs.backgroundAll({ sessionID })).toEqual([])
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          expect(yield* Fiber.join(running)).toMatchObject({ ok: true, value: { exitCode: 0 } })
          // A finished job stays listed, so this proves the command never had one for the session to take.
          expect(yield* jobs.get(started!.id)).toBeUndefined()
        }),
      )
    }),
  )

  parity.live("uses configured line limits", () =>
    withTempDir((tmp) => {
      reset()
      return Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            path.join(tmp.path, "vaxon.json"),
            JSON.stringify({ tool_output: { max_lines: 2, max_bytes: 1_000 } }),
          ),
        )
        const settled = yield* withSession(tmp.path, (registry) =>
          executeTool(registry, call({ command: lineOverflowCommand }, "call-line-overflow")),
        )
        expect(settled.metadata).toMatchObject({ exit: 0, truncated: true })
        const content = settled.content?.[0]
        if (!content || content.type !== "text") throw new Error("Expected text content")
        // Windows shells emit CRLF; the assertion targets line limits, not line endings.
        expect(content.text.replaceAll("\r\n", "\n")).toMatch(
          /^one\n\n\[line 2 of 3 cut \(\d+ bytes\); full output saved to [^\]]+\]\n\nthree$/,
        )
      })
    }),
  )
})
