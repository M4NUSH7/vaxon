import fs from "fs/promises"
import { realpathSync } from "node:fs"
import os from "os"
import path from "path"
import { describe, expect } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { AppNodeBuilder } from "@vaxon/core/effect/app-node-builder"
import { makeLocationNode } from "@vaxon/util/effect/app-node"
import { Bus } from "@vaxon/core/bus"
import { Config } from "@vaxon/core/config"
import { Environment } from "@vaxon/core/environment/index"
import { Global } from "@vaxon/util/global"
import { Location } from "@vaxon/core/location"
import { FileAccess } from "@vaxon/core/file-access"
import { Flag } from "@vaxon/core/flag"
import { Agent } from "@vaxon/core/agent"
import { Job } from "@vaxon/core/job"
import { Session } from "@vaxon/core/session"
import { Permission } from "@vaxon/core/permission"
import { PermissionSaved } from "@vaxon/core/permission/saved"
import { PluginSupervisor } from "@vaxon/core/plugin/supervisor"
import { RipgrepBinary } from "@vaxon/core/ripgrep/binary"
import { Shell } from "@vaxon/core/shell"
import { ShellSelect } from "@vaxon/core/shell/select"
import { ShellPersistent } from "@vaxon/schema/shell-persistent"
import { ShellTool } from "@vaxon/core/tool/plugin/shell"
import { ToolOutput } from "@vaxon/core/tool-output"
import { node } from "@vaxon/core/tool"
import { tmpdir, withTempDir } from "./fixture/tmpdir"
import { Expected } from "./lib/session-message"
import { toolIdentity, executeTool, registerToolPlugin, toolDefinitions } from "./lib/tool"
import {
  sessionID,
  assertions,
  permissionHooks,
  reset,
  nodes,
  ripgrepDirectory,
  replacements,
  productionIt,
  it,
  parity,
  permissionIt,
  call,
  isWindows,
  cwdCommand,
  helloCommand,
  stderrCommand,
  mixedOutputCommand,
  bodyExitCommand,
  overflowCommand,
  withSession,
  withScanner,
  runPermissionCommand,
} from "./fixture/tool-shell"

describe("ShellTool scanner permissions", () => {
  const test = isWindows || !Bun.which("sh") ? permissionIt.live.skip : permissionIt.live

  test("declarations reuse approvals while substitutions retain reject/once/always behavior", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const saved = yield* PermissionSaved.Service
        const location = yield* Location.Service
        yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["printf *"] })
        const marker = path.join(fixture.active, "marker")
        const approved = yield* runPermissionCommand(
          registry,
          "export SCAN_TEST=hello; unset SCAN_TEST; printf hello > marker",
          marker,
          [],
        )
        expect(approved.requests).toEqual([])
        expect(approved.exit).toMatchObject({
          _tag: "Success",
          value: { status: "completed", metadata: { exit: 0 } },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")
        expect((yield* saved.list()).map((item) => item.resource)).toEqual(["printf *"])

        yield* Effect.forEach(yield* saved.list(), (item) => saved.remove(item.id))
        const command = 'export SCAN_TEST=$(printf hello); printf %s "$SCAN_TEST" > marker'
        const prompts: Permission.Request[] = []
        for (const reply of ["reject", "once", "always", undefined] as const) {
          yield* Effect.promise(() => fs.rm(marker, { force: true }))
          const result = yield* runPermissionCommand(registry, command, marker, reply ? [reply] : [])
          prompts.push(...result.requests)
          if (reply === "reject") {
            expect(Exit.isFailure(result.exit)).toBe(true)
            if (Exit.isFailure(result.exit))
              expect(
                result.exit.cause.reasons.some(
                  (reason) => Cause.isDieReason(reason) && reason.defect instanceof Permission.DeclinedError,
                ),
              ).toBe(true)
            expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
            continue
          }
          expect(result.exit).toMatchObject({
            _tag: "Success",
            value: { status: "completed", metadata: { exit: 0 } },
          })
          expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")
          if (reply === "once") expect(yield* saved.list()).toEqual([])
        }
        expect(prompts).toHaveLength(3)
        for (const request of prompts) {
          expect(request).toMatchObject({
            action: "shell",
            resources: ["printf hello", 'printf %s "$SCAN_TEST" > marker'],
            save: ["printf *", "printf *"],
          })
        }
        expect((yield* saved.list()).map((item) => item.resource)).toEqual(["printf *"])

        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "shell", resource: "printf hello", effect: "deny" }]
          }),
        )
        yield* Effect.promise(() => fs.rm(marker))
        const denied = yield* runPermissionCommand(registry, command, marker, [])
        expect(denied.exit).toMatchObject({
          _tag: "Success",
          value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))

  test("unanalyzable commands run under allow-all rules", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const result = yield* runPermissionCommand(registry, "alias p=true; printf hello > marker", marker, [])
        expect(result.requests).toEqual([])
        expect(result.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")
      }),
    ))

  test("unanalyzable commands are denied when a shell deny rule could be bypassed", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [
              { action: "*", resource: "*", effect: "allow" },
              { action: "shell", resource: "rm *", effect: "deny" },
            ]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const result = yield* runPermissionCommand(registry, "alias p=true; printf hello > marker", marker, [])
        expect(result.requests).toEqual([])
        expect(result.exit).toMatchObject({
          _tag: "Success",
          value: {
            status: "error",
            error: {
              message: expect.stringContaining(
                "Portable shell scanner cannot analyze command: dynamic-execution. A shell deny rule is configured",
              ),
            },
          },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))

  test("unanalyzable commands ask for the exact command and any directory without saving", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const saved = yield* PermissionSaved.Service
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [
              { action: "shell", resource: "alias *", effect: "allow" },
              { action: "external_directory", resource: path.join(fixture.outside, "*"), effect: "allow" },
            ]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const command = "alias p=true; printf hello > marker"
        const approved = yield* runPermissionCommand(registry, command, marker, ["always"])

        expect(approved.requests).toMatchObject([{ action: "external_directory", resources: ["*"] }])
        expect(approved.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")

        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "external_directory", resource: "*", effect: "allow" }]
          }),
        )
        yield* Effect.promise(() => fs.rm(marker))
        const asked = yield* runPermissionCommand(registry, command, marker, ["always"])
        expect(asked.requests).toMatchObject([
          { action: "shell", resources: [command], metadata: { reason: "dynamic-execution" } },
        ])
        expect(asked.requests.map((request) => request.save)).toEqual([undefined])
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")
        expect(yield* saved.list()).toEqual([])

        yield* Effect.promise(() => fs.rm(marker))
        const repeat = yield* runPermissionCommand(registry, command, marker, ["reject"])
        expect(repeat.requests).toHaveLength(1)
        expect(Exit.isFailure(repeat.exit)).toBe(true)
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))

  test("pipeline redirect keeps the redirect target visible to exact approval and denial", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const saved = yield* PermissionSaved.Service
        const location = yield* Location.Service
        yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["printf hello", "cat"] })
        const marker = path.join(fixture.active, "marker")
        const command = "printf hello | cat > marker"
        const unapprovedRedirect = yield* runPermissionCommand(registry, command, marker, ["reject"])
        expect(unapprovedRedirect.requests).toMatchObject([
          { action: "shell", resources: ["printf hello", "cat > marker"], save: ["printf *", "cat *"] },
        ])
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)

        yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["cat > marker"] })
        const exact = yield* runPermissionCommand(registry, command, marker, [])
        expect(exact.requests).toEqual([])
        expect(exact.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")

        yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["printf *", "cat *"] })
        yield* Effect.promise(() => fs.rm(marker))
        const broad = yield* runPermissionCommand(registry, command, marker, [])
        expect(broad.requests).toEqual([])
        expect(broad.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")

        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "shell", resource: "* > marker", effect: "deny" }]
          }),
        )
        yield* Effect.promise(() => fs.rm(marker))
        const denied = yield* runPermissionCommand(registry, command, marker, [])
        expect(denied.requests).toEqual([])
        expect(denied.exit).toMatchObject({
          _tag: "Success",
          value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))

  test("external-directory rejection stops execution before a workspace marker is written", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "shell", resource: "*", effect: "allow" }]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const command = `cd '${fixture.outside}' && pwd -P && printf reached > '${marker}'`
        for (const reply of ["reject", "once"] as const) {
          const result = yield* runPermissionCommand(registry, command, marker, [reply])
          expect(result.requests).toMatchObject([
            { action: "external_directory", resources: [path.join(fixture.outside, "*")] },
          ])
          if (reply === "reject") {
            expect(Exit.isFailure(result.exit)).toBe(true)
            if (Exit.isFailure(result.exit))
              expect(
                result.exit.cause.reasons.some(
                  (reason) => Cause.isDieReason(reason) && reason.defect instanceof Permission.DeclinedError,
                ),
              ).toBe(true)
            expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
            continue
          }
          expect(result.exit).toMatchObject({
            _tag: "Success",
            value: {
              status: "completed",
              metadata: { exit: 0 },
              content: [{ type: "text", text: `${fixture.outside}\n` }],
            },
          })
          expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("reached")
        }
      }),
    ))

  test("a numeric symlink operand still reaches outside without an external-directory prompt", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.symlink(fixture.outside, path.join(fixture.active, "123")))
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [
              { action: "shell", resource: "*", effect: "allow" },
              { action: "external_directory", resource: "*", effect: "deny" },
            ]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const result = yield* runPermissionCommand(
          registry,
          `cd 123 && pwd -P && printf reached > '${marker}'`,
          marker,
          [],
        )
        expect(result.requests).toEqual([])
        expect(result.exit).toMatchObject({
          _tag: "Success",
          value: {
            status: "completed",
            metadata: { exit: 0 },
            content: [{ type: "text", text: `${fixture.outside}\n` }],
          },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("reached")
      }),
    ))

  test("a continued directory operand resolves to the destination and enforces external-directory deny", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [
              { action: "shell", resource: "*", effect: "allow" },
              { action: "external_directory", resource: path.join(fixture.outside, "*"), effect: "deny" },
            ]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const command = `cd ../out\\\nside && pwd -P && printf reached > '${marker}'`
        const denied = yield* runPermissionCommand(registry, command, marker, [])
        expect(denied.requests).toEqual([])
        expect(denied.exit).toMatchObject({
          _tag: "Success",
          value: {
            status: "error",
            error: { message: expect.stringContaining("Permission denied: external_directory") },
          },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))
})

describe("ShellTool conditional process substitution", () => {
  const test = isWindows || !Bun.which("bash") ? permissionIt.live.skip : permissionIt.live
  test("a nested deny prevents the substitution from running", () =>
    withScanner(
      (registry, directory) =>
        Effect.gen(function* () {
          const agents = yield* Agent.Service
          yield* agents.transform((editor) =>
            editor.update(toolIdentity.agent, (agent) => {
              agent.permissions = [
                { action: "shell", resource: "*", effect: "allow" },
                { action: "shell", resource: "printf *", effect: "deny" },
              ]
            }),
          )
          const marker = path.join(directory.active, "marker")
          const result = yield* runPermissionCommand(
            registry,
            '[[ -n <(printf reached > marker) ]]; wait "$!"',
            marker,
            [],
          )
          expect(result.exit).toMatchObject({
            _tag: "Success",
            value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
          })
          expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
        }),
      "bash",
    ))

  // `wait` on a process substitution's $! needs Bash 4.4; macOS's /bin/bash 3.2 reports it is not a child.
  const bash = Bun.which("bash")
  const waitTest =
    bash &&
    Number(Bun.spawnSync([bash, "-c", "echo $(( BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] ))"]).stdout.toString()) >=
      404
      ? test
      : permissionIt.live.skip
  for (const reply of ["reject", "always"] as const) {
    ;(reply === "always" ? waitTest : test)(`conditional substitutions respect ${reply}`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const saved = yield* PermissionSaved.Service
            const location = yield* Location.Service
            yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["wait *"] })
            const marker = path.join(directory.active, "marker")
            const command = '[[ -n <(printf reached > marker) ]]; wait "$!"'
            const result = yield* runPermissionCommand(registry, command, marker, [reply])
            expect(result.requests).toMatchObject([
              { action: "shell", resources: ["printf reached > marker", 'wait "$!"'], save: ["printf *", "wait *"] },
            ])
            if (reply === "reject") {
              expect(Exit.isFailure(result.exit)).toBe(true)
              expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
              return
            }
            expect(result.exit).toMatchObject({
              _tag: "Success",
              value: { status: "completed", metadata: { exit: 0 } },
            })
            expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("reached")
            yield* Effect.promise(() => fs.unlink(marker))
            const repeat = yield* runPermissionCommand(registry, command, marker, reply === "always" ? [] : ["reject"])
            expect(repeat.requests).toHaveLength(reply === "always" ? 0 : 1)
            expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(reply === "always")
          }),
        "bash",
      ),
    )
  }
})

describe("ShellTool compound syntax approval compatibility", () => {
  for (const fixture of [
    {
      shell: "zsh",
      command: 'for value ($(printf a)) do printf %s "$value"; done',
      output: "a",
      saved: ["printf *"],
    },
    {
      shell: "bash",
      command: 'printf %s "$(probe() case value in (value) printf hello;; esac; probe)"',
      output: "hello",
      saved: ["printf *", "probe *"],
    },
  ]) {
    const test = isWindows || !Bun.which(fixture.shell) ? permissionIt.live.skip : permissionIt.live
    test(`${fixture.shell}: ${fixture.command}`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const saved = yield* PermissionSaved.Service
            const location = yield* Location.Service
            yield* saved.add({ projectID: location.project.id, action: "shell", resources: fixture.saved })
            const result = yield* runPermissionCommand(
              registry,
              fixture.command,
              path.join(directory.active, "marker"),
              [],
            )
            expect(result.requests).toEqual([])
            expect(result.exit).toMatchObject({
              _tag: "Success",
              value: {
                status: "completed",
                metadata: { exit: 0 },
                content: [{ type: "text", text: fixture.output }],
              },
            })
          }),
        fixture.shell,
      ))
  }
})

describe("ShellTool ordinary shell syntax", () => {
  for (const shell of ["bash", "zsh"]) {
    const test = isWindows || !Bun.which(shell) ? permissionIt.live.skip : permissionIt.live
    for (const fixture of [
      {
        name: "heredoc substitution",
        command: "cat <<EOF\n$(printf hello)\nEOF",
        output: "hello\n",
        saved: ["cat *", "printf *"],
      },
      {
        name: "function and case",
        command: 'greet() { case "$1" in a) printf hello;; *) printf other;; esac; }; greet a',
        output: "hello",
        saved: ["greet *", "printf *"],
      },
      {
        name: "arithmetic statement",
        command: 'count=1; ((count += 1)); printf %s "$count"',
        output: "2",
        saved: ["((count += 1)) *", "printf *"],
      },
    ]) {
      test(`${shell}: ${fixture.name} reuses existing approvals`, () =>
        withScanner(
          (registry, directory) =>
            Effect.gen(function* () {
              const saved = yield* PermissionSaved.Service
              const location = yield* Location.Service
              yield* saved.add({ projectID: location.project.id, action: "shell", resources: fixture.saved })
              const result = yield* runPermissionCommand(
                registry,
                fixture.command,
                path.join(directory.active, "marker"),
                [],
              )
              expect(result.requests).toEqual([])
              expect(result.exit).toMatchObject({
                _tag: "Success",
                value: {
                  status: "completed",
                  metadata: { exit: 0 },
                  content: [{ type: "text", text: fixture.output }],
                },
              })
            }),
          shell,
        ))
    }

    test(`${shell}: a loop body deny prevents execution`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const agents = yield* Agent.Service
            yield* agents.transform((editor) =>
              editor.update(toolIdentity.agent, (agent) => {
                agent.permissions = [
                  { action: "shell", resource: "*", effect: "allow" },
                  { action: "shell", resource: "printf *", effect: "deny" },
                ]
              }),
            )
            const marker = path.join(directory.active, "marker")
            const result = yield* runPermissionCommand(
              registry,
              "for value in a; do printf body > marker; done",
              marker,
              [],
            )
            expect(result.exit).toMatchObject({
              _tag: "Success",
              value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
            })
            expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
          }),
        shell,
      ))
  }

  const pwsh = process.env.SHELL_SCAN_PWSH ?? Bun.which("pwsh") ?? Bun.which("powershell")
  const test = pwsh ? permissionIt.live : permissionIt.live.skip
  for (const command of [
    'Write-Output "$(Write-Output hello)"',
    "function Show-Value { Write-Output hello }; Show-Value",
    "Write-Output @'\nhello\n'@",
  ]) {
    test(`PowerShell: ordinary syntax reuses approvals: ${command}`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const saved = yield* PermissionSaved.Service
            const location = yield* Location.Service
            yield* saved.add({
              projectID: location.project.id,
              action: "shell",
              resources: ["Write-Output *", "Show-Value *"],
            })
            const result = yield* runPermissionCommand(registry, command, path.join(directory.active, "marker"), [])
            expect(result.requests).toEqual([])
            expect(result.exit).toMatchObject({
              _tag: "Success",
              value: { status: "completed", metadata: { exit: 0 } },
            })
            if (Exit.isSuccess(result.exit))
              expect(result.exit.value.content?.[0]).toEqual(Expected.text(isWindows ? "hello\r\n" : "hello\n"))
          }),
        pwsh ?? "pwsh",
      ))
  }

  for (const [command, pattern] of [
    ["Write-Output\thello", "Write-Output\t*"],
    ["& 'Write-Output' hello", "& 'Write-Output' *"],
    ["Write-Output `\n  hello", "Write-Output *"],
  ]) {
    test(`PowerShell: always allow covers repeat execution and preserves exact deny: ${command}`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const marker = path.join(directory.active, "marker")
            const first = yield* runPermissionCommand(registry, command, marker, ["always"])
            expect(first.requests).toMatchObject([{ action: "shell", resources: [command], save: [pattern] }])
            expect(first.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
            const repeat = yield* runPermissionCommand(registry, command, marker, [])
            expect(repeat.requests).toEqual([])
            expect(repeat.exit).toMatchObject({
              _tag: "Success",
              value: { status: "completed", metadata: { exit: 0 } },
            })

            const agents = yield* Agent.Service
            yield* agents.transform((editor) =>
              editor.update(toolIdentity.agent, (agent) => {
                agent.permissions = [{ action: "shell", resource: command, effect: "deny" }]
              }),
            )
            const denied = yield* runPermissionCommand(registry, command, marker, [])
            expect(denied.exit).toMatchObject({
              _tag: "Success",
              value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
            })
          }),
        pwsh ?? "pwsh",
      ))
  }
})

describe("ShellTool", () => {
  productionIt.live(
    "registers and returns real successful output from the active Location",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const definitions = yield* toolDefinitions(registry)
            const definition = definitions.find((tool) => tool.name === "shell")
            expect(definition?.description).toStartWith("Execute a shell command and return its output.")
            expect(definition?.description).toContain(ShellPersistent.wording.cleanup)
            expect(definition?.inputSchema).not.toHaveProperty("properties.timeout.maximum")
            expect(definition?.inputSchema).toHaveProperty("properties.persistent")
            // Code Mode receives the declared output schema, including the command output text and truncation flag.
            expect(definition?.outputSchema).toHaveProperty("properties.output")
            expect(definition?.outputSchema).toHaveProperty("properties.truncated.type", "boolean")
            expect(definition?.outputSchema?.required).toContain("truncated")
            expect(
              (yield* toolDefinitions(registry, [{ action: "shell", resource: "*", effect: "deny" }])).map(
                (tool) => tool.name,
              ),
            ).not.toContain("shell")

            const settled = yield* executeTool(registry, call({ command: helloCommand }))
            expect(settled.status).toBe("completed")
            expect(settled.metadata).toMatchObject({ exit: 0, truncated: false })
            expect(settled.content).toEqual([{ type: "text", text: "hello" }])
            expect(assertions).toMatchObject([
              {
                sessionID,
                action: "shell",
                resources: isWindows
                  ? ["[Console]::Out.Write('hello')", "Start-Sleep -Milliseconds 100"]
                  : [helloCommand],
                agent: toolIdentity.agent,
                source: { type: "tool", messageID: toolIdentity.messageID, id: "call-shell" },
              },
            ])
            expect(assertions[0]?.save).toEqual(isWindows ? ["[Console]::Out.Write(*", "Start-Sleep *"] : ["printf *"])
          }),
        )
      }),
    { timeout: 15_000 },
  )

  productionIt.live(
    "uses the session environment instead of the server environment",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            yield* sessions.environment({
              sessionID,
              variables: { VAXON_SESSION_ENV_TEST: "from-session" },
            })
            const command = isWindows
              ? "[Console]::Out.Write($env:VAXON_SESSION_ENV_TEST)"
              : 'printf %s "$VAXON_SESSION_ENV_TEST"'

            const settled = yield* executeTool(registry, call({ command }))

            expect(settled.status).toBe("completed")
            expect(settled.content?.[0]).toEqual({ type: "text", text: "from-session" })
          }),
        )
      }),
    { timeout: 15_000 },
  )

  productionIt.live(
    "identifies agent shell commands without inheriting a stale session ID",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            yield* sessions.environment({
              sessionID,
              variables: { AGENT: "0", VAXON: "0", AI_AGENT: "", VAXON_SESSION_ID: "stale" },
            })
            const command = isWindows
              ? '[Console]::Out.Write("$env:AGENT|$env:VAXON|$env:AI_AGENT|$env:VAXON_SESSION_ID")'
              : 'printf %s "$AGENT|$VAXON|$AI_AGENT|$VAXON_SESSION_ID"'
            const settled = yield* executeTool(registry, call({ command }))

            expect(settled.status).toBe("completed")
            expect(settled.content?.[0]).toEqual({ type: "text", text: `1|1|vaxon|${sessionID}` })
          }),
        )
      }),
    { timeout: 15_000 },
  )

  productionIt.live(
    "appends the ripgrep directory to PATH",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const command = isWindows ? "[Console]::Out.Write($env:PATH)" : 'printf %s "$PATH"'
            const settled = yield* executeTool(registry, call({ command }))

            expect(settled.status).toBe("completed")
            const part = settled.content?.[0]
            expect(part?.type === "text" ? part.text.split(path.delimiter).at(-1) : undefined).toBe(ripgrepDirectory)
          }),
        )
      }),
    { timeout: 15_000 },
  )

  productionIt.live(
    "preserves an outer AI_AGENT marker in agent shell commands",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            yield* sessions.environment({ sessionID, variables: { AI_AGENT: "outer-agent" } })
            const command = isWindows ? "[Console]::Out.Write($env:AI_AGENT)" : 'printf %s "$AI_AGENT"'
            const settled = yield* executeTool(registry, call({ command }))

            expect(settled.status).toBe("completed")
            expect(settled.content?.[0]).toEqual({ type: "text", text: "outer-agent" })
          }),
        )
      }),
    { timeout: 15_000 },
  )

  it.live("resolves a relative workdir from the active Location", () =>
    withTempDir((tmp) => {
      reset()
      return Effect.promise(() => fs.mkdir(path.join(tmp.path, "src"))).pipe(
        Effect.andThen(
          withSession(tmp.path, (registry) => executeTool(registry, call({ command: cwdCommand, workdir: "src" }))),
        ),
        Effect.andThen((settled) =>
          Effect.sync(() =>
            expect(settled.content?.[0]).toMatchObject(
              Expected.text(expect.stringContaining(realpathSync(path.join(tmp.path, "src")))),
            ),
          ),
        ),
      )
    }),
  )

  it.live("reports a missing workdir", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        executeTool(registry, call({ command: cwdCommand, workdir: "missing" })),
      ).pipe(
        Effect.andThen((settled) =>
          Effect.sync(() =>
            expect(settled).toEqual({
              status: "error",
              error: {
                type: "unknown",
                message: `Working directory does not exist: ${path.join(tmp.path, "missing")}`,
              },
            }),
          ),
        ),
      )
    }),
  )

  it.live(
    "permissions compound commands separately",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          executeTool(registry, call({ command: "printf one && printf two" }, "call-compound")),
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              expect(assertions).toHaveLength(1)
              expect(assertions[0]).toMatchObject({
                resources: ["printf one", "printf two"],
                save: ["printf *", "printf *"],
              })
            }),
          ),
        )
      }),
    { timeout: 15_000 },
  )

  it.live(
    "captures stderr-only and mixed stdout/stderr output",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const stderr = yield* executeTool(registry, call({ command: stderrCommand }, "call-stderr"))
            expect(stderr.metadata).toMatchObject({ exit: 0, truncated: false })
            expect(stderr.content?.[0]).toEqual({ type: "text", text: "stderr only" })

            const mixed = yield* executeTool(registry, call({ command: mixedOutputCommand }, "call-mixed"))
            expect(mixed.metadata).toMatchObject({ exit: 0, truncated: false })
            const output = mixed.content?.[0]?.type === "text" ? mixed.content[0].text : ""
            expect(output).toContain("stdout")
            expect(output).toContain("stderr")
          }),
        )
      }),
    { timeout: 15_000 },
  )

  it.live("rejects a workdir that stops being a directory during approval", () =>
    withTempDir((tmp) => {
      reset()
      const workdir = path.join(tmp.path, "src")
      permissionHooks.after = (input) =>
        input.action === "shell"
          ? Effect.promise(async () => {
              await fs.rm(workdir, { recursive: true })
              await fs.writeFile(workdir, "not a directory")
            }).pipe(Effect.orDie)
          : Effect.void
      return Effect.promise(() => fs.mkdir(workdir)).pipe(
        Effect.andThen(
          withSession(tmp.path, (registry) => executeTool(registry, call({ command: cwdCommand, workdir: "src" }))),
        ),
        Effect.andThen((settled) =>
          Effect.sync(() => {
            expect(settled).toMatchObject({
              status: "error",
              error: { message: `Working directory is not a directory: ${workdir}` },
            })
            expect(assertions.map((input) => input.action)).toEqual(["shell"])
          }),
        ),
      )
    }),
  )

  it.live(
    "deduplicates external directory approvals across workdir and directory-change commands",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
        ([active, outside]) => {
          const command = isWindows
            ? `Set-Location -LiteralPath '${outside.path}'; (Get-Location).Path`
            : `cd '${outside.path}' && pwd`
          return withSession(active.path, (registry) =>
            Effect.forEach([{ command }, { command, workdir: outside.path }], (input) =>
              Effect.gen(function* () {
                reset()
                const settled = yield* executeTool(registry, call(input, "call-external-cd"))
                expect(settled).toMatchObject({ status: "completed" })
                expect(assertions.map((item) => item.action)).toEqual(["external_directory", "shell"])
                expect(assertions[0]).toMatchObject({
                  resources: [path.join(realpathSync(outside.path), "*").replaceAll("\\", "/")],
                  sessionID,
                  agent: toolIdentity.agent,
                  source: { type: "tool", messageID: toolIdentity.messageID, id: "call-external-cd" },
                })
              }),
            ),
          )
        },
        ([active, outside]) =>
          Effect.promise(() =>
            Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
          ),
      ),
    { timeout: 15_000 },
  )

  it.live("approves an expanded external home directory", () =>
    withTempDir((tmp) => {
      reset()
      const command = isWindows ? "Set-Location $HOME; (Get-Location).Path" : "cd ~ && pwd"
      return withSession(tmp.path, (registry) => executeTool(registry, call({ command }, "call-external-home"))).pipe(
        Effect.andThen(
          Effect.sync(() => {
            expect(assertions.map((item) => item.action)).toEqual(["external_directory", "shell"])
            expect(assertions[0]?.resources[0]).toStartWith(Global.Path.home.replaceAll("\\", "/"))
          }),
        ),
      )
    }),
  )

  it.live(
    "does not execute after external-directory or shell denial",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
        ([active, outside]) =>
          Effect.gen(function* () {
            reset()
            permissionHooks.deny = "external_directory"
            yield* withSession(active.path, (registry) =>
              executeTool(registry, call({ command: cwdCommand, workdir: outside.path })),
            )
            expect(assertions.map((item) => item.action)).toEqual(["external_directory"])

            reset()
            permissionHooks.deny = "shell"
            yield* withSession(active.path, (registry) => executeTool(registry, call({ command: cwdCommand })))
            expect(assertions.map((item) => item.action)).toEqual(["shell"])
          }),
        ([active, outside]) =>
          Effect.promise(() =>
            Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
          ),
      ),
    { timeout: 15_000 },
  )

  it.live("asks for malformed syntax across channels without partial execution", () =>
    Effect.gen(function* () {
      if (isWindows) return
      for (const channel of ["local", "dev", "latest"] as const) {
        const channelSupervisor = makeLocationNode({
          name: `test/shell-plugins-${channel}`,
          layer: Layer.effectDiscard(
            registerToolPlugin(ShellTool.Plugin, {
              app: { name: "opencode", version: "test", channel },
            }),
          ),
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
        yield* withTempDir((tmp) =>
          Effect.gen(function* () {
            reset()
            permissionHooks.deny = "shell"
            const command = 'printf hello > marker\necho "'
            const settled = yield* withSession(tmp.path, (registry) =>
              Effect.gen(function* () {
                const selection = yield* ShellSelect.Service
                yield* selection.transform((editor) => editor.configure("sh"))
                return yield* executeTool(registry, call({ command }, `call-channel-${channel}`))
              }),
            )
            expect(settled).toMatchObject({
              status: "error",
              error: { message: expect.stringContaining("Permission denied: shell") },
            })
            expect(assertions).toMatchObject([
              { action: "external_directory", resources: ["*"], save: undefined },
              { action: "shell", resources: [command], save: undefined, metadata: { reason: "unterminated-quote" } },
            ])
            expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "marker")).exists())).toBe(false)
          }).pipe(
            Effect.provide(
              AppNodeBuilder.build(nodes, [...replacements, PluginSupervisor.node.replace(channelSupervisor)]),
            ),
          ),
        )
      }
    }),
  )

  for (const shell of ["sh", "zsh"]) {
    const test = isWindows || !Bun.which(shell) ? it.live.skip : it.live
    test(
      `preserves arithmetic and directory permissions in ${shell}`,
      () =>
        withTempDir((tmp) =>
          Effect.gen(function* () {
            reset()
            yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "one", "two"), { recursive: true }))
            yield* withSession(tmp.path, (registry) =>
              Effect.gen(function* () {
                const selection = yield* ShellSelect.Service
                yield* selection.transform((editor) => editor.configure(shell))
                for (const [command, output] of [
                  ["echo $((1 + 1))", "2\n"],
                  ["cd ~ && pwd", `${realpathSync(os.homedir())}\n`],
                  ["cd one&&cd two&&pwd", `${path.join(tmp.path, "one", "two")}\n`],
                ]) {
                  const settled = yield* executeTool(registry, call({ command }, `call-parity-${command}`))
                  expect(settled.status).toBe("completed")
                  expect(settled.metadata).toMatchObject({ exit: 0 })
                  expect(settled.content?.[0]).toMatchObject({ type: "text", text: output })
                }
              }),
            )
            expect(assertions.map((item) => item.action)).toEqual(["shell", "external_directory", "shell", "shell"])
            expect(assertions[1]?.resources).toEqual([path.join(realpathSync(os.homedir()), "*")])
            expect(assertions[0]).toMatchObject({ resources: ["echo $((1 + 1))"], save: ["echo *"] })
            expect(assertions[2]).toMatchObject({ resources: ["pwd"], save: ["pwd *"] })
            expect(assertions[3]).toMatchObject({ resources: ["pwd"], save: ["pwd *"] })
          }),
        ),
      { timeout: 15_000 },
    )
  }

  parity.live("keeps non-zero exits useful", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        executeTool(registry, call({ command: bodyExitCommand }, "call-nonzero")),
      ).pipe(
        Effect.andThen((settled) =>
          Effect.sync(() => {
            expect(settled.status).toBe("completed")
            expect(settled.metadata).toMatchObject({ exit: 7, truncated: false })
            expect(settled.content).toEqual([
              { type: "text", text: "body" },
              { type: "text", text: "Exit code: 7" },
            ])
          }),
        ),
      )
    }),
  )

  it.live(
    "puts the exit status after the truncation marker when overflowing output fails",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          executeTool(
            registry,
            call(
              { command: `${overflowCommand(ToolOutput.MAX_BYTES + 1024)}${isWindows ? "; exit 3" : " && exit 3"}` },
              "call-overflow-nonzero",
            ),
          ),
        ).pipe(
          Effect.andThen((settled) =>
            Effect.sync(() => {
              expect(settled.metadata).toMatchObject({
                exit: 3,
                truncated: true,
              })
              expect(settled.output).toEqual({
                output: expect.stringContaining(`full output saved to ${settled.output.fullOutputPath}]`),
                truncated: true,
                fullOutputPath: expect.any(String),
                exitCode: 3,
                wallTimeSeconds: expect.any(Number),
              })
              expect(settled.content).toEqual([
                Expected.text(
                  expect.stringMatching(
                    /^output-start[^]*\n\n\[part of line 1 of 1 cut \(1 KB\); full output saved to [^\]]+\]\n\n[^]*output-end$/,
                  ),
                ),
                { type: "text", text: "Exit code: 3" },
              ])
            }),
          ),
        )
      }),
    { timeout: 15_000 },
  )
})
