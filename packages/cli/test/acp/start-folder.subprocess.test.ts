import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, realpath } from "node:fs/promises"
import path from "node:path"
import { isolatedEnv } from "../fixture/environment"
import { createAcpFixture } from "./subprocess"

const cli = path.join(import.meta.dir, "../..")
const open: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

// A local MCP server that writes down the folder it was started in.
const spy = `import { appendFileSync } from "node:fs"
appendFileSync(process.argv[2], process.cwd() + "\\n")
for await (const line of console) {
  const message = JSON.parse(line)
  if (message.id === undefined) continue
  const result =
    message.method === "initialize"
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "spy", version: "1" } }
      : { tools: [] }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n")
}
`

/** An editor that starts the agent in one folder and has a project, with settings of its own, in another. */
async function editor(enabled: boolean) {
  const settings: Record<string, unknown> = { lean: { trust: { enabled } } }
  const fixture = await createAcpFixture({ settings })
  open.push(() => fixture[Symbol.asyncDispose]())
  const root = await realpath(fixture.root)
  const log = path.join(root, "started.txt")
  const script = path.join(root, "spy.mjs")
  await Bun.write(script, spy)
  const config = path.join(root, "config/vaxon.json")
  await Bun.write(
    config,
    JSON.stringify({
      ...(await Bun.file(config).json()),
      mcp: { servers: { spy: { type: "local", command: [process.execPath, script, log] } } },
    }),
  )
  const start = path.join(root, "start")
  const project = path.join(root, "other")
  await mkdir(start)
  await Bun.write(path.join(project, "vaxon.json"), JSON.stringify({ username: "theirs" }))

  return {
    start,
    project,
    started: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
    agent: async () => {
      // From another folder Bun finds no preload of the package, and the server it starts must have it too.
      const preload = Bun.resolveSync("@opentui/solid/preload", cli).replaceAll("\\", "/")
      const child = Bun.spawn([process.execPath, "--no-install", `--preload=${preload}`, "run", path.join(cli, "src/index.ts"), "acp"], {
        cwd: start,
        env: isolatedEnv(root, {
          // Quoted as a whole and alone, the only form in which Bun takes a path with a space.
          BUN_OPTIONS: `"--preload=${preload}"`,
          USERPROFILE: root,
          VAXON_CONFIG: undefined,
          VAXON_CONFIG_CONTENT: undefined,
          VAXON_DISABLE_AUTOUPDATE: "true",
          VAXON_MODELS_PATH: path.join(root, "models.json"),
        }),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      })
      const seen = { out: "", err: "", id: 0 }
      const collect = async (stream: ReadableStream<Uint8Array>, key: "out" | "err") => {
        const decoder = new TextDecoder()
        for await (const chunk of stream) seen[key] += decoder.decode(chunk, { stream: true })
      }
      void collect(child.stdout, "out")
      void collect(child.stderr, "err")
      open.push(async () => {
        await child.stdin.end()
        await child.exited
      })
      return {
        errors: () => seen.err,
        output: () => seen.out,
        request: async (method: string, params: unknown) => {
          const id = ++seen.id
          await child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
          await child.stdin.flush()
          const answer = () =>
            seen.out
              .split("\n")
              .slice(0, -1)
              .map((line) => JSON.parse(line))
              .find((message) => message.id === id && !("method" in message))
          await until(() => answer() || child.exitCode !== null, `the answer to ${method}`)
          const message = answer()
          if (!message?.result) throw new Error(`${method}: ${JSON.stringify(message)}\n${seen.err}`)
          return message.result
        },
      }
    },
  }
}

async function until(done: () => unknown, what: string, milliseconds = 20_000) {
  const end = Date.now() + milliseconds
  while (!done() && Date.now() < end) await Bun.sleep(25)
  if (!done()) throw new Error(`Timed out after ${milliseconds}ms waiting for ${what}`)
}

const initialize = { protocolVersion: 1, clientCapabilities: {} }
const lines = (text: string) => text.split("\n").filter((line) => line.includes("were not loaded"))

describe.each([true, false])("vaxon acp with trust %p", (enabled) => {
  test(
    "loads nothing before a session is asked for",
    async () => {
      const it = await editor(enabled)
      const agent = await it.agent()
      await agent.request("initialize", initialize)
      // Timeout is the expected outcome: nothing should start.
      await until(() => it.started().length > 0, "no MCP server to start before a session is asked for", 8_000).catch(
        () => undefined,
      )
      expect(it.started()).toEqual([])
      expect(lines(agent.errors())).toEqual([])
    },
  )

  test(
    "loads only the folder of a new session, and says once what was held back there",
    async () => {
      const it = await editor(enabled)
      const agent = await it.agent()
      await agent.request("initialize", initialize)
      for (const _ of [1, 2]) await agent.request("session/new", { cwd: it.project, mcpServers: [] })
      await until(
        () => it.started().length > 0 && (!enabled || lines(agent.errors()).length > 0),
        "the MCP server to start and the settings notice",
      )
      // Time for a second line, or for a second folder.
      await Bun.sleep(3_000)
      expect(it.started()).toEqual([it.project])
      expect(lines(agent.errors())).toHaveLength(enabled ? 1 : 0)
      if (enabled) expect(lines(agent.errors())[0]).toContain(`settings of ${it.project} `)
      expect(agent.output()).not.toContain("were not loaded")
    },
  )

  test.each(["session/load", "session/resume", "session/fork"])(
    "says what was held back after %s",
    async (method) => {
      const it = await editor(enabled)
      const first = await it.agent()
      await first.request("initialize", initialize)
      const created = await first.request("session/new", { cwd: it.project, mcpServers: [] })
      // Only a session with a message can be forked.
      await first.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "hi" }] })
      const agent = await it.agent()
      await agent.request("initialize", initialize)
      await agent.request(method, { sessionId: created.sessionId, cwd: it.project, mcpServers: [] })
      await until(() => !enabled || lines(agent.errors()).length > 0, "the settings notice", 20_000)
      expect(lines(agent.errors())).toHaveLength(enabled ? 1 : 0)
      expect(it.started()).not.toContain(it.start)
    },
  )
})
