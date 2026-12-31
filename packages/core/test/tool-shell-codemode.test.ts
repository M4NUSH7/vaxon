import path from "path"
import { describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Schema, Stream, Tracer } from "effect"
import { TestClock } from "effect/testing"
import { CodeMode, Tool } from "@vaxon/codemode"
import { Bus } from "@vaxon/core/bus"
import { CodeModeCatalog } from "@vaxon/core/codemode/catalog"
import { CodeModeTool } from "@vaxon/core/codemode/tool"
import { Automation } from "@vaxon/schema/automation"
import { Job } from "@vaxon/core/job"
import { SessionEvent } from "@vaxon/core/session/event"
import { Permission } from "@vaxon/core/permission"
import { Shell } from "@vaxon/core/shell"
import { ID } from "@vaxon/schema/shell"
import { ShellPersistent } from "@vaxon/schema/shell-persistent"
import { ShellTool } from "@vaxon/core/tool/plugin/shell"
import { ToolOutput } from "@vaxon/core/tool-output"
import { CallID, durablePhases } from "@vaxon/core/tool"
import type { Context } from "@vaxon/core/tool"
import { PluginHooks } from "@vaxon/core/plugin/hooks"
import { withTempDir } from "./fixture/tmpdir"
import { eventually, waitUntil } from "./lib/eventually"
import { toolIdentity, executeTool, noToolCalls } from "./lib/tool"
import {
  sessionID,
  reset,
  it,
  codeModeIt,
  call,
  isWindows,
  helloCommand,
  idleCommand,
  bodyExitCommand,
  writePayload,
  progressOverflowCommand,
  withSession,
  runScript,
  runningShell,
  runQuietShells,
  durableShell,
  evicted,
} from "./fixture/tool-shell"

describe("ShellTool", () => {
  it.live(
    "keeps a CodeMode shell result's exit code and output path when the execute output is truncated",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            yield* registry.transform((editor) =>
              editor.update("shell", (tool) => {
                tool.options = { ...tool.options, codemode: true }
              }),
            )
            const cat = yield* writePayload(
              tmp.path,
              "cm-exec-truncated.txt",
              "x".repeat(ShellTool.CODEMODE_MAX_BYTES + 1024),
            )
            const command = `${cat}${isWindows ? "; exit 3" : " && exit 3"}`
            const result = yield* executeTool(registry, {
              sessionID,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-truncated-shell",
                name: "execute",
                input: { code: `return await tools.shell(${JSON.stringify({ command })})` },
              },
            })
            expect(result.status).toBe("completed")
            const toolOutput = yield* ToolOutput.Service
            const truncated = yield* toolOutput.truncate({ content: result.content!, metadata: result.metadata })
            expect(truncated.metadata?.truncated).toBe(true)
            const text = truncated.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
            const shell = JSON.parse(result.output.output)
            expect(shell.truncated).toBe(true)
            expect(shell.fullOutputPath).toEqual(expect.any(String))
            expect(text).toStartWith(
              `{"exitCode":3,"truncated":true,"fullOutputPath":${JSON.stringify(shell.fullOutputPath)},"wallTimeSeconds":${shell.wallTimeSeconds},"output":"`,
            )
          }),
        )
      }),
    { timeout: 15_000 },
  )

  codeModeIt.live("reports truncated on Code Mode shell results for short and cut outputs", () =>
    withTempDir((tmp) => {
      reset()
      return Effect.gen(function* () {
        const overflow =
          Array.from({ length: 22_000 }, (_, i) => `line-${String(i + 1).padStart(5, "0")}-${"a".repeat(44)}`).join(
            "\n",
          ) + "\n"
        const cutCommand = yield* writePayload(tmp.path, "cm-cut.txt", overflow)
        return yield* withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const shortOk = yield* runScript(registry, "call-cm-short-ok", {
              code: `return await tools.shell(${JSON.stringify({ command: helloCommand })})`,
            })
            expect(shortOk.status).toBe("completed")
            expect(JSON.parse(shortOk.output.output)).toEqual({
              exitCode: 0,
              truncated: false,
              wallTimeSeconds: expect.any(Number),
              output: "hello",
            })

            const shortFail = yield* runScript(registry, "call-cm-short-fail", {
              code: `return await tools.shell(${JSON.stringify({ command: bodyExitCommand })})`,
            })
            expect(shortFail.status).toBe("completed")
            expect(JSON.parse(shortFail.output.output)).toEqual({
              exitCode: 7,
              truncated: false,
              wallTimeSeconds: expect.any(Number),
              output: "body",
            })

            const cut = yield* runScript(registry, "call-cm-truncated", {
              code: `return await tools.shell(${JSON.stringify({ command: cutCommand })})`,
            })
            expect(cut.status).toBe("completed")
            const parsed = JSON.parse(cut.output.output)
            expect(parsed).toEqual({
              exitCode: 0,
              truncated: true,
              fullOutputPath: expect.any(String),
              wallTimeSeconds: expect.any(Number),
              output: expect.stringContaining(`full output saved to ${parsed.fullOutputPath}]`),
            })
            expect(parsed.output).toStartWith("line-00001-")
            expect(parsed.output.trimEnd()).toEndWith(`line-22000-${"a".repeat(44)}`)
            expect(Buffer.byteLength(parsed.output, "utf-8")).toBeGreaterThan(ShellTool.CODEMODE_MAX_BYTES - 8 * 1024)
            const full = yield* Effect.promise(() => Bun.file(parsed.fullOutputPath).text())
            expect(full.replace(/\r\n/g, "\n")).toBe(overflow)
          }),
        )
      })
    }),
  )

  codeModeIt.live("returns up to 1 MiB untruncated in Code Mode while keeping model-facing content capped", () =>
    withTempDir((tmp) => {
      reset()
      return Effect.gen(function* () {
        const payload =
          Array.from({ length: ToolOutput.MAX_LINES + 500 }, (_, i) => `line-${i + 1}-${"x".repeat(20)}`).join("\n") +
          "\n"
        const command = yield* writePayload(tmp.path, "cm-medium.txt", payload)
        yield* Effect.promise(() =>
          Bun.write(
            path.join(tmp.path, "vaxon.json"),
            JSON.stringify({ tool_output: { max_lines: 2, max_bytes: 1_000 } }),
          ),
        )
        return yield* withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const script = yield* runScript(registry, "call-cm-medium", {
              code: `const r = await tools.shell(${JSON.stringify({ command })}); return { truncated: r.truncated, fullOutputPath: r.fullOutputPath, bytes: r.output.replace(/\\r\\n/g, "\\n").length }`,
            })
            expect(script.status).toBe("completed")
            expect(JSON.parse(script.output.output)).toEqual({ truncated: false, bytes: payload.length })

            const direct = yield* executeTool(registry, call({ command }, "call-direct-medium"))
            expect(direct.status).toBe("completed")
            expect(direct.metadata).toMatchObject({ exit: 0, truncated: true })
          }),
        )
      })
    }),
  )

  codeModeIt.live("lets an explicit larger tool_output.max_bytes raise the Code Mode shell cap", () =>
    withTempDir((tmp) => {
      reset()
      return Effect.gen(function* () {
        const payload = "a".repeat(ShellTool.CODEMODE_MAX_BYTES + 4096)
        const command = yield* writePayload(tmp.path, "cm-large.txt", payload)
        yield* Effect.promise(() =>
          Bun.write(path.join(tmp.path, "vaxon.json"), JSON.stringify({ tool_output: { max_bytes: 2 * 1024 * 1024 } })),
        )
        return yield* withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const script = yield* runScript(registry, "call-cm-large", {
              code: `const r = await tools.shell(${JSON.stringify({ command })}); return { truncated: r.truncated, bytes: r.output.length }`,
            })
            expect(script.status).toBe("completed")
            expect(JSON.parse(script.output.output)).toEqual({ truncated: false, bytes: payload.length })
          }),
        )
      })
    }),
  )

  codeModeIt.live("gives Code Mode shells a timeout that stops the command and no background parameter", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const snapshot = yield* registry.snapshot()
          // Pinned: listed even when the catalog has no room for other tools, with the result contract in the field
          // annotations.
          const pinned = CodeModeCatalog.build(snapshot.codeModeCatalog!).blocks.filter(
            (block) => block._tag === "tool",
          )
          expect(pinned.map(CodeModeCatalog.key)).toEqual(["tool:shell"])
          expect(pinned[0]!.text).toContain("Execute a shell command and return its output.")
          expect(pinned[0]!.text).toContain("A command still running after its timeout is stopped and the call throws.")
          expect(pinned[0]!.text).toContain("timeout?:")
          expect(pinned[0]!.text).toContain(
            "Stops the command and throws after this many milliseconds (default 600000, 0 for no timeout).",
          )
          expect(pinned[0]!.text).not.toContain("background?:")
          expect(pinned[0]!.text).not.toContain("after their timeout move to the background")
          expect(pinned[0]!.text).not.toContain("Background commands return immediately")
          expect(pinned[0]!.text).toContain("truncated: boolean")
          expect(pinned[0]!.text).toContain("shellID")
          expect(pinned[0]!.text).toContain("there are no separate stdout or stderr fields")
          expect(pinned[0]!.text).toContain("persistent?:")
          expect(pinned[0]!.text).toContain(ShellPersistent.wording.marker)
          expect(pinned[0]!.text).toContain(ShellPersistent.wording.cleanup)
        }),
      )
    }),
  )

  codeModeIt.effect("stops a Code Mode shell at its timeout and fails the call with the output so far", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const command = isWindows
            ? "[Console]::Out.Write('partial'); Start-Sleep -Seconds 60"
            : "echo $$ > pid; printf partial; sleep 60"
          const running = yield* runScript(registry, "call-shell-timeout", {
            code: `return await tools.shell({ command: ${JSON.stringify(command)}, timeout: 200 })`,
          }).pipe(Effect.forkScoped({ startImmediately: true }))
          const shell = yield* Shell.Service
          // Starting PowerShell alone takes longer than the timeout, so the clock stands still until the output is there.
          const started = yield* eventually(
            shell.list().pipe(Effect.map((list) => list.find((info) => info.command === command))),
            (info) => info !== undefined,
          )
          const id = started!.id
          yield* waitUntil(shell.output(id).pipe(Effect.map((page) => page.output.includes("partial"))))
          yield* TestClock.adjust("200 millis")
          yield* waitUntil(shell.get(id).pipe(Effect.map((info) => info.status === "timeout")))
          const result = yield* Fiber.join(running)
          expect(result.output).toMatchObject({ error: true })
          expect(result.output.output).toContain(
            `\`${command}\` was stopped at its 0.2-second timeout. If it needs longer, pass a larger timeout (or 0 for no timeout).\n\nOutput so far:\npartial`,
          )
          if (isWindows) return
          // The call settles once the command's whole process group has exited.
          const pid = Number(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "pid")).text()))
          expect(pid).toBeGreaterThan(0)
          expect(() => process.kill(-pid, 0)).toThrow()
        }),
      )
    }),
  )

  codeModeIt.live("runs a durable Code Mode shell through its plugin hooks", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          const events: Array<{ phase: string; id: CallID }> = []
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool === "shell") events.push({ phase: `before ${event.codemode}`, id: event.id })
            }),
          )
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool !== "shell" || event.status !== "completed") return
              events.push({ phase: `after ${event.codemode}`, id: event.id })
            }),
          )
          const result = yield* runScript(registry, "call-durable-hooks", {
            code: `return await tools.shell(${JSON.stringify({ command: helloCommand })})`,
          })
          expect(result.status).toBe("completed")
          expect(JSON.parse(result.output.output)).toMatchObject({ exitCode: 0, output: "hello" })
          // The registry ran the durable call through the same plugin hooks as a direct call, for one call ID.
          expect(events.map((event) => event.phase)).toEqual(["before true", "after true"])
          expect(events[0]!.id).toBe(events[1]!.id)
        }),
      )
    }),
  )

  codeModeIt.live("reports a durable Code Mode shell start failure through execute.after", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          const failures: Array<{ message: string; cause?: string }> = []
          const workdir = path.join(tmp.path, "missing")
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool !== "shell" || event.status !== "error") return
              failures.push({
                message: event.error.message,
                ...(event.error.error instanceof Error ? { cause: event.error.error.message } : {}),
              })
            }),
          )
          const result = yield* runScript(registry, "call-durable-start-failure", {
            code: `try { return await tools.shell(${JSON.stringify({ command: helloCommand, workdir })}) } catch (error) { return error.message }`,
          })
          // The program sees the same unwrapped failure a direct call gives the model.
          expect(result.status).toBe("completed")
          expect(result.output.output).toBe(`Working directory does not exist: ${workdir}`)
          // A start failure after execute.before still settles through execute.after with the tool's error.
          expect(failures).toEqual([
            {
              message: `Unable to execute command: ${helloCommand}`,
              cause: `Working directory does not exist: ${workdir}`,
            },
          ])
        }),
      )
    }),
  )

  codeModeIt.live("saves a durable shell call whose input gained a BigInt in a before hook", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          const inputs: unknown[] = []
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool !== "shell") return
              event.input = { ...(event.input as Record<string, unknown>), count: 1n }
            }),
          )
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool === "shell" && event.status === "completed") inputs.push(event.input)
            }),
          )
          const result = yield* runScript(registry, "call-durable-bigint", {
            code: `return await tools.shell(${JSON.stringify({ command: helloCommand })})`,
          })
          // The BigInt cannot be saved, so the decoded input stands in rather than failing after the spawn.
          expect(result.status).toBe("completed")
          expect(JSON.parse(result.output.output)).toMatchObject({ exitCode: 0, output: "hello" })
          expect(inputs).toEqual([{ command: helloCommand }])
        }),
      )
    }),
  )

  codeModeIt.live("names a durable shell's call on its start and wait spans", () =>
    withTempDir((tmp) => {
      reset()
      const spans: Tracer.NativeSpan[] = []
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options)
          spans.push(span)
          return span
        },
      })
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          let callID: CallID | undefined
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool === "shell") callID = event.id
            }),
          )
          const result = yield* runScript(registry, "call-durable-spans", {
            code: `return await tools.shell(${JSON.stringify({ command: helloCommand })})`,
          })
          expect(result.status).toBe("completed")
          const id = callID!
          // The shell spans its start and wait create name the call, as a direct call's shell spans do.
          for (const name of ["Shell.create", "Shell.result"] as const) {
            expect(
              spans
                .filter((span) => span.name === name && span.attributes.get("gen_ai.tool.call.id") === id)
                .map((span) => Object.fromEntries(span.attributes)),
            ).toEqual([expect.objectContaining({ "gen_ai.tool.call.id": id })])
          }
        }),
      ).pipe(Effect.withTracer(tracer))
    }),
  )

  codeModeIt.live("keeps a durable Code Mode shell running across a suspend and resumes its output", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-shell"),
            progress: () => Effect.void,
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const tool = durableShell(info, context, counters)
          const runtime = () => CodeMode.make({ tools: { shell: tool } })
          // Prints, then waits for a gate the test opens only after the suspend succeeds: the suspend lands while
          // the command is still running.
          const gate = path.join(tmp.path, "gate")
          const command = isWindows
            ? `[Console]::Out.Write('started'); while (!(Test-Path ${JSON.stringify(gate)})) { Start-Sleep -Milliseconds 20 }; [Console]::Out.Write('done')`
            : `printf started; while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.02; done; printf done`
          const program = runtime().program(`return await tools.shell(${JSON.stringify({ command })})`, undefined, {
            runId: "durable-shell",
          })
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(counters.started))

          const suspended = yield* program.suspend()
          if (suspended.ok !== "suspended") throw new Error("the run was not suspended")
          expect(yield* Fiber.join(run)).toEqual(suspended)
          // Suspending detached the call: the command keeps running and cancel was never called.
          expect(counters).toMatchObject({ starts: 1, cancels: 0 })
          const running = yield* Shell.Service.use((shell) => shell.get(shellID))
          expect(running.status).toBe("running")

          // A fresh runtime resumes from the saved bytes and reconnects by shell ID, without starting again.
          yield* Effect.promise(() => Bun.write(gate, ""))
          const outcome = yield* runtime().resume(CodeMode.toBytes(suspended.state)).run()
          expect(outcome).toMatchObject({ ok: true, value: { exitCode: 0, output: "starteddone" } })
          expect(counters).toMatchObject({ starts: 1, cancels: 0 })
          const finished = yield* Shell.Service.use((shell) => shell.get(shellID))
          expect(finished.status).toBe("exited")
        }),
      )
    }),
  )

  codeModeIt.live("reads a durable Code Mode shell's output when it finishes while suspended", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-shell-finished"),
            progress: () => Effect.void,
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const tool = durableShell(info, context, counters)
          const runtime = () => CodeMode.make({ tools: { shell: tool } })
          // The command waits for a gate the test creates only after the suspend succeeds.
          const gate = path.join(tmp.path, "gate")
          const command = isWindows
            ? `while (!(Test-Path ${JSON.stringify(gate)})) { Start-Sleep -Milliseconds 20 }; [Console]::Out.Write('finished')`
            : `while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.02; done; printf finished`
          const program = runtime().program(`return await tools.shell(${JSON.stringify({ command })})`, undefined, {
            runId: "durable-shell-finished",
          })
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(counters.started))
          const suspended = yield* program.suspend()
          if (suspended.ok !== "suspended") throw new Error("the run was not suspended")
          expect(yield* Fiber.join(run)).toEqual(suspended)

          // The command exits while the program is suspended; resume still reads its output and exit code.
          yield* Effect.promise(() => Bun.write(gate, ""))
          const exited = yield* Shell.Service.use((shell) => shell.wait(shellID))
          expect(exited.status).toBe("exited")
          const outcome = yield* runtime().resume(CodeMode.toBytes(suspended.state)).run()
          expect(outcome).toMatchObject({ ok: true, value: { exitCode: 0, output: "finished" } })
          expect(counters).toMatchObject({ starts: 1, cancels: 0 })
        }),
      )
    }),
  )

  codeModeIt.live("keeps a suspended Code Mode shell's result past the exited cap until the resume reads it", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-shell-retained"),
            progress: () => Effect.void,
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const tool = durableShell(info, context, counters)
          const runtime = () => CodeMode.make({ tools: { shell: tool } })
          const gate = path.join(tmp.path, "gate")
          const command = isWindows
            ? `while (!(Test-Path ${JSON.stringify(gate)})) { Start-Sleep -Milliseconds 20 }; [Console]::Out.Write('kept')`
            : `while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.02; done; printf kept`
          const program = runtime().program(`return await tools.shell(${JSON.stringify({ command })})`, undefined, {
            runId: "durable-shell-retained",
          })
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(counters.started))
          const suspended = yield* program.suspend()
          if (suspended.ok !== "suspended") throw new Error("the run was not suspended")
          expect(yield* Fiber.join(run)).toEqual(suspended)

          const shell = yield* Shell.Service
          const jobs = yield* Job.Service
          yield* Effect.promise(() => Bun.write(gate, ""))
          expect((yield* shell.wait(shellID)).status).toBe("exited")
          // The job read the result while the call was suspended; that must not let newer completions evict it.
          yield* jobs.wait({ id: shellID })
          yield* runQuietShells(shell)
          const outcome = yield* runtime().resume(CodeMode.toBytes(suspended.state)).run()
          expect(outcome).toMatchObject({ ok: true, value: { exitCode: 0, output: "kept" } })
          // The resumed call read it, so now it is evictable.
          yield* runQuietShells(shell)
          expect(yield* shell.get(shellID).pipe(Effect.flip)).toBeInstanceOf(Shell.NotFoundError)
        }),
      )
    }),
  )

  codeModeIt.live("cancels and kills a durable Code Mode shell on a real interrupt", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-shell-interrupt"),
            progress: () => Effect.void,
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const tool = durableShell(info, context, counters)
          const runtime = CodeMode.make({ tools: { shell: tool } })
          const program = runtime.program(
            `return await tools.shell(${JSON.stringify({ command: idleCommand })})`,
            undefined,
            {
              runId: "durable-shell-interrupt",
            },
          )
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(counters.started))
          yield* Fiber.interrupt(run)
          // A real abort cancels the call once, and the cancel kills the command.
          expect(counters.cancels).toBe(1)
          const exited = yield* Shell.Service.use((shell) => shell.wait(shellID)).pipe(Effect.timeout("5 seconds"))
          expect(exited.status).toBe("killed")
        }),
      )
    }),
  )

  codeModeIt.live("stops a durable Code Mode shell interrupted right after its spawn", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const durable = durablePhases(info.execute)
          if (durable === undefined) throw new Error("shell is not registered as a durable tool")
          const spawned = yield* Deferred.make<string>()
          const release = yield* Deferred.make<void>()
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-spawn-abort"),
            // Holds start inside its uninterruptible region after the spawn, so the abort lands as that region ends.
            progress: (update) =>
              Deferred.succeed(spawned, String(update.shellID)).pipe(Effect.andThen(Deferred.await(release))),
            tool: noToolCalls,
          }
          const start = yield* durable
            .start({ command: idleCommand }, context)
            .pipe(Effect.forkScoped({ startImmediately: true }))
          const shellID = ID.make(yield* Deferred.await(spawned))
          start.interruptUnsafe()
          yield* Deferred.succeed(release, undefined)
          expect(Exit.hasInterrupts(yield* Fiber.await(start))).toBe(true)
          const exited = yield* Shell.Service.use((shell) => shell.wait(shellID)).pipe(Effect.timeout("5 seconds"))
          expect(exited.status).toBe("killed")
        }),
      )
    }),
  )

  codeModeIt.live("stops and releases a durable Code Mode shell whose start fails after its spawn", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const durable = durablePhases(info.execute)
          if (durable === undefined) throw new Error("shell is not registered as a durable tool")
          let shellID: ID | undefined
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-start-fails"),
            progress: (update) =>
              Effect.suspend(() => {
                shellID = ID.make(String(update.shellID))
                return Effect.die(new Error("progress failed"))
              }),
            tool: noToolCalls,
          }
          const exit = yield* durable.start({ command: idleCommand }, context).pipe(Effect.exit)
          expect(Exit.isFailure(exit)).toBe(true)
          const shell = yield* Shell.Service
          const stopped = yield* shell.wait(shellID!).pipe(Effect.timeout("5 seconds"))
          expect(stopped.status).toBe("killed")
          // Released, so newer unretained completions take it past the cap.
          const quiet = isWindows ? "[Console]::Out.Write('x')" : "printf x"
          yield* Effect.forEach(
            Array.from({ length: 26 }),
            () =>
              shell.create({ command: quiet, timeout: 0 }).pipe(Effect.flatMap((created) => shell.wait(created.id))),
            { concurrency: 4, discard: true },
          )
          yield* evicted(shell, shellID!)
        }),
      )
    }),
  )

  codeModeIt.live("stops a durable Code Mode shell an unawaited call leaves behind", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const spawned = yield* Deferred.make<string>()
          const release = yield* Deferred.make<void>()
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-unawaited"),
            progress: (update) =>
              Deferred.succeed(spawned, String(update.shellID)).pipe(Effect.andThen(Deferred.await(release))),
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const runtime = CodeMode.make({
            tools: {
              shell: durableShell(info, context, counters),
              // Ends the program only once the unawaited shell call has spawned, so the abort lands after it.
              hold: Tool.make({
                description: "Waits for the shell to spawn",
                input: Schema.Struct({}),
                execute: () => Deferred.await(spawned),
              }),
            },
          })
          const program = runtime.program(
            `tools.shell(${JSON.stringify({ command: idleCommand })}); await tools.hold(); return "done"`,
            undefined,
            { runId: "durable-shell-unawaited" },
          )
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(spawned))
          yield* Deferred.succeed(release, undefined)
          // The program never awaited the call, so ending it interrupts the start: the command must not outlive it.
          expect(yield* Fiber.join(run)).toMatchObject({ ok: true })
          const exited = yield* Shell.Service.use((shell) => shell.wait(shellID)).pipe(Effect.timeout("5 seconds"))
          expect(exited.status).toBe("killed")
        }),
      )
    }),
  )

  codeModeIt.live("moves only the script to the background at the script's timeout", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const timeouts: number[] = []
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("shell", "create.before", (event) =>
            Effect.sync(() => {
              timeouts.push(event.timeout)
            }),
          )
          const bus = yield* Bus.Service
          const notice = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          // 0 disables the timeout, large timeouts are not capped, and omitting timeout uses the default.
          const unlimited = JSON.stringify({ command: bodyExitCommand, timeout: 0 })
          const defaulted = JSON.stringify({ command: bodyExitCommand })
          const long = JSON.stringify({ command: progressOverflowCommand(6, "release"), timeout: 9_000_000 })
          const result = yield* runScript(registry, "call-parallel-shells", {
            code: `return await Promise.all([tools.shell(${unlimited}), tools.shell(${defaulted}), tools.shell(${long})])`,
            timeout: 300,
          }).pipe(Effect.timeout("5 seconds"))
          expect(result.status).toBe("completed")
          const jobID = String(result.metadata?.jobID)
          expect(result.output.output).toContain(jobID)
          const running = yield* runningShell(progressOverflowCommand(6, "release"))
          // A script's shell names the execute call, the one clients have in the transcript.
          expect(running.metadata.callID).toBe("call-parallel-shells")
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          // The shell finished inside the script, so the script's result holds its final output.
          const payload = (yield* Fiber.join(notice)).valueOrUndefined?.data.item.payload
          expect(payload).toMatchObject({
            text: expect.stringMatching(
              /\{"exitCode":0,"truncated":false,"wallTimeSeconds":[\d.]+,"output":"xxxxxx"\}\]/,
            ),
            metadata: { source: "codemode", jobID, state: "completed" },
          })
          expect(timeouts).toEqual([0, 600_000, 9_000_000])
        }),
      )
    }),
  )

  codeModeIt.live("moves only the script to the background when the user backgrounds the session", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const jobs = yield* Job.Service
          const bus = yield* Bus.Service
          const notice = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const command = progressOverflowCommand(6, "release")
          const script = yield* runScript(registry, "call-user-background", {
            code: `return await tools.shell(${JSON.stringify({ command })})`,
            timeout: 60_000,
          }).pipe(Effect.forkScoped({ startImmediately: true }))
          yield* runningShell(command)
          const moved = yield* jobs.backgroundAll({ sessionID })
          expect(moved.map((job) => job.type)).toEqual(["codemode"])
          const result = yield* Fiber.join(script)
          const jobID = String(result.metadata?.jobID)
          expect(result.output.output).toContain(`Script ${jobID} was moved to the background.`)
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          // The script got the shell's real result, not a "moved to the background" stand-in.
          const payload = (yield* Fiber.join(notice)).valueOrUndefined?.data.item.payload
          expect(payload).toMatchObject({
            text: expect.stringMatching(
              /\{"exitCode":0,"truncated":false,"wallTimeSeconds":[\d.]+,"output":"xxxxxx"\}/,
            ),
            metadata: { source: "codemode", jobID, state: "completed" },
          })
        }),
      )
    }),
  )

  codeModeIt.live("runs a multi-line command from an input block exactly, in a script and in an automation", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const text = ['echo "$HOME" `date` ${x} C:\\temp', "EOF", "  last"].join("\n")
          // A heredoc inside the block needs a different tag than the block's own.
          const command = isWindows ? ["[Console]::Out.Write(@'", text, "'@)"] : ["cat <<'TXT'", text, "TXT"]
          const script = [
            "// @input: cmd <<'END'",
            ...command,
            "END",
            "return (await tools.shell({ command: inputs.cmd })).output",
          ].join("\n")
          // Input blocks are a full Code Mode feature, which needs the session's services.
          const services = yield* CodeModeTool.services
          const result = yield* executeTool(
            registry,
            {
              sessionID,
              ...toolIdentity,
              call: { type: "tool-call", id: "call-block-shell", name: "execute", input: { code: script } },
            },
            { mode: { full: true, agents: false }, services },
          )
          expect(result.status).toBe("completed")
          expect(result.output.output.trimEnd()).toBe(text)
          const automation = yield* registry.check({
            code: script,
            tools: ["shell"],
            bindings: {},
            mode: { full: true, agents: false },
            services,
            policy: Permission.Policy.fromRules([{ action: "*", resource: "*", effect: "allow" }]),
            limits: { timeoutMs: 30_000, maxOutputBytes: 32 * 1024 },
            context: {
              sessionID,
              ...toolIdentity,
              progress: () => Effect.void,
              automation: { id: Automation.ID.make("aut_shell_block") },
            },
          })
          expect(automation).toMatchObject({ ok: true, value: result.output.output })
        }),
      )
    }),
  )
})
