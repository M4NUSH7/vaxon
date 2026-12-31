import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import os from "node:os"
import { FakeProvider } from "@vaxon/lean/testing/provider"
import { TestTool } from "@vaxon/lean/testing/tool"
import { renderHelp } from "./fixture/help"
import { ClientError, Vaxon } from "@vaxon/client/promise"
import { VAXON_VERSION } from "../src/version"
import path from "node:path"
import { createMiniConnection, mergeInput as mergeInteractiveInput, resolveMiniTarget } from "../src/mini"
import { mergeInput as mergeNonInteractiveInput, parseRunModel } from "../src/run/run"
import { parseSessionTargetModel } from "../src/session-target"

async function cli(args: string[]) {
  const child = Bun.spawn([process.execPath, "run", "src/index.ts", ...args], {
    cwd: path.join(import.meta.dir, ".."),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

describe.concurrent("mini command", () => {
  test("uses piped stdin as the initial prompt", () => {
    expect(mergeInteractiveInput("from stdin", undefined)).toBe("from stdin")
    expect(mergeInteractiveInput("from stdin", "from flag")).toBe("from stdin\nfrom flag")
  })

  test("constructs a fresh authenticated client for a replacement endpoint", async () => {
    const authorization: Array<string | null> = []
    const initial = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({
          version: VAXON_VERSION,
          pid: process.pid,
          urls: [],
          paths: { tmp: "/tmp/vaxon" },
        })
      },
    })
    const replacement = Bun.serve({
      port: 0,
      fetch(request) {
        authorization.push(request.headers.get("authorization"))
        return Response.json({
          version: VAXON_VERSION,
          pid: process.pid,
          urls: [],
          paths: { tmp: "/tmp/vaxon" },
        })
      },
    })
    const controller = new AbortController()
    let signal: AbortSignal | undefined

    try {
      const connection = createMiniConnection({
        endpoint: { url: initial.url.toString() },
        reconnect: async (next) => {
          signal = next
          return {
            url: replacement.url.toString(),
            auth: { type: "basic", username: "replacement", password: "secret" },
          }
        },
      })
      const client = await connection.reconnect?.(controller.signal)
      if (!client) throw new Error("Expected a replacement client")
      await client.server.info()

      expect(client).not.toBe(connection.sdk)
      expect(signal).toBe(controller.signal)
      expect(authorization).toEqual([`Basic ${btoa("replacement:secret")}`])
      expect(createMiniConnection({ endpoint: { url: initial.url.toString() } }).reconnect).toBeUndefined()
    } finally {
      initial.stop(true)
      replacement.stop(true)
    }
  })

  test("re-resolves a managed target when the endpoint moves before transport construction", async () => {
    const initial = Vaxon.make({ baseUrl: "https://initial.vaxon.test" })
    const replacement = Vaxon.make({ baseUrl: "https://replacement.vaxon.test" })
    const controller = new AbortController()
    const seen: (typeof initial)[] = []
    let reconnects = 0

    const result = await resolveMiniTarget({
      sdk: initial,
      reconnect: async (signal) => {
        expect(signal).toBe(controller.signal)
        reconnects++
        if (reconnects === 1) throw new Error("service still moving")
        return replacement
      },
      signal: controller.signal,
      resolve: async (sdk) => {
        seen.push(sdk)
        if (sdk === initial) throw new ClientError("Transport")
        return "ses-replacement"
      },
    })

    expect(seen).toEqual([initial, replacement])
    expect(reconnects).toBe(2)
    expect(result).toEqual({ sdk: replacement, value: "ses-replacement" })
  })

  test("merges non-interactive argument and stdin input", () => {
    expect(mergeNonInteractiveInput("from args", "from stdin")).toBe("from args\nfrom stdin")
    expect(mergeNonInteractiveInput(undefined, "from stdin")).toBe("from stdin")
  })

  test("parses model variants from the model reference", () => {
    expect(JSON.stringify(parseRunModel("openrouter/openai/gpt-5#high"))).toBe(
      JSON.stringify({ model: { providerID: "openrouter", modelID: "openai/gpt-5" }, variant: "high" }),
    )
    expect(parseSessionTargetModel("openrouter/openai/gpt-5#high")).toEqual({
      providerID: "openrouter",
      id: "openai/gpt-5",
      variant: "high",
    })
  })

  test("is registered in the preview CLI", async () => {
    const result = await renderHelp(["--help"])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toMatch(/^  mini[ \t]+Start the minimal interactive interface\r?$/m)
    expect(result.stdout).toMatch(/^  run[ \t]+Run Vaxon with a message\r?$/m)
  })

  test("exposes run without legacy interactive, attach, or command modes", async () => {
    const result = await renderHelp(["run", "--help"])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("--server string")
    expect(result.stdout).not.toContain("--interactive")
    expect(result.stdout).not.toContain("--variant")
    expect(result.stdout).not.toContain("--attach")
    expect(result.stdout).not.toContain("--command")
  })

  test("keeps option-like prompt text after the argument separator", async () => {
    const result = await cli(["run", "--server", "http://127.0.0.1:1", "--", "--foo"])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).not.toContain("You must provide a message")
  })

  test("passes explicit selections to session creation without catalog preflight", async () => {
    const requests: string[] = []
    let session: unknown
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        requests.push(url.pathname)
        if (url.pathname === "/api/info")
          return Response.json({
            version: VAXON_VERSION,
            pid: process.pid,
            urls: [],
            paths: { tmp: "/tmp/vaxon" },
          })
        if (url.pathname === "/api/location")
          return Response.json({ directory: process.cwd(), project: { id: "global", directory: process.cwd() } })
        if (url.pathname === "/api/session") {
          session = await request.json()
          return new Response("boom", { status: 500 })
        }
        return new Response(undefined, { status: 404 })
      },
    })

    try {
      const result = await cli([
        "run",
        "--server",
        server.url.toString(),
        "--model",
        "definitely/missing",
        "--agent",
        "definitely-missing",
        "hi",
      ])

      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain("UnexpectedStatus")
      expect(session).toMatchObject({
        agent: "definitely-missing",
        model: { providerID: "definitely", id: "missing" },
      })
      expect(requests).not.toContain("/api/model")
      expect(requests).not.toContain("/api/agent")
      expect(requests).not.toContain("/api/location/wait")
    } finally {
      server.stop(true)
    }
  })

  test("reports pre-admission errors as JSON", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname === "/api/session") return new Response("boom", { status: 500 })
        return Response.json({
          version: "incompatible",
          pid: process.pid,
          urls: [],
          paths: { tmp: "/tmp/vaxon" },
        })
      },
    })

    try {
      const result = await cli(["run", "--format", "json", "--server", server.url.toString(), "hi"])

      expect(result.exitCode).toBe(1)
      expect(JSON.parse(result.stdout)).toMatchObject({
        type: "error",
        sessionID: "",
        error: { type: "unknown", message: "UnexpectedStatus: 500" },
      })
    } finally {
      server.stop(true)
    }
  })

  test("reports server connection errors as JSON", async () => {
    const result = await cli(["run", "--format", "json", "--server", "http://127.0.0.1:1", "hi"])

    expect(result.exitCode).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({
      type: "error",
      sessionID: "",
      error: {
        type: "unknown",
        message: expect.stringMatching(/^Could not reach server at http:\/\/127\.0\.0\.1:1: \S/),
      },
    })
  })

  test("uses the shared V2 server option instead of an attach command", async () => {
    const result = await renderHelp(["mini", "--help"])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("--server string")
    expect(result.stdout).toContain("--prompt, -p string")
    expect(result.stdout).toContain("--replay")
    expect(result.stdout).toContain("disable with --no-replay")
    expect(result.stdout).toContain("--replay-limit integer")
    expect(result.stdout).toContain("Limit replay to the newest N messages (default: 200)")
    expect(result.stdout).not.toContain("SUBCOMMANDS")
  })

  test("routes local and explicit-server invocations into mini", async () => {
    const result = await cli(["mini", "--no-replay", "--server", "http://127.0.0.1:1"])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("vaxon mini requires a TTY stdout")
  })
})

const cliRoot = path.join(import.meta.dir, "..")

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

/** A server with a session in one folder, and the small interface for it, started in another in a real terminal. */
async function elsewhere(enabled: boolean) {
  const steps: string[] = []
  const clock = { at: Date.now() }
  const step = (name: string) => {
    steps.push(`${name} ${((Date.now() - clock.at) / 1000).toFixed(1)} s`)
    clock.at = Date.now()
  }
  const provider = FakeProvider.start([])
  provider.script(() => ({ text: "answered-by-the-fake" }))
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "vaxon-mini-")))
  const log = path.join(root, "started.txt")
  await Bun.write(path.join(root, "spy.mjs"), spy)
  const tool = await TestTool.start({
    trust: true,
    settings: {
      model: "test/test-model",
      providers: { test: provider.settings() },
      lean: { trust: { enabled } },
      mcp: { servers: { spy: { type: "local", command: [process.execPath, path.join(root, "spy.mjs"), log] } } },
    },
  })
  step("server started")
  const started = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [])
  const asked = path.join(root, "asked")
  const other = path.join(root, "other")
  await mkdir(asked)
  await Bun.write(path.join(other, "vaxon.json"), JSON.stringify({ username: "theirs" }))
  const stop = async () => {
    await tool.stop()
    await provider.stop()
    await rm(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 })
  }
  const session = await tool
    .createSession({ title: "Elsewhere", location: { directory: other } })
    .then(async (id) => {
      step("session created")
      await tool.prompt(id, "hi")
      step("prompt done")
      return id
    })
    .catch(async (error) => {
      await stop()
      throw error
    })
  const mini = async (args: readonly string[]) => {
    clock.at = Date.now()
    const { spawn } = await import(Bun.resolveSync("bun-pty", path.join(cliRoot, "../core")))
    const kept = ["PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "LANG"]
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => kept.includes(name.toUpperCase()))),
      HOME: tool.home,
      USERPROFILE: tool.home,
      XDG_CACHE_HOME: path.join(tool.home, ".cache"),
      XDG_CONFIG_HOME: path.join(tool.home, ".config"),
      XDG_DATA_HOME: path.join(tool.home, ".local/share"),
      XDG_STATE_HOME: path.join(tool.home, ".local/state"),
      VAXON_DISABLE_MODELS_FETCH: "true",
      VAXON_DISABLE_AUTOUPDATE: "true",
      VAXON_PASSWORD: tool.password,
    }
    const child = spawn(
      process.execPath,
      [
        "--no-install",
        `--preload=${Bun.resolveSync("@opentui/solid/preload", cliRoot)}`,
        "run",
        path.join(cliRoot, "src/index.ts"),
        "mini",
        "--server",
        tool.url,
        ...args.map((arg) => (arg === "SESSION" ? session : arg)),
      ],
      { name: "xterm-256color", cols: 200, rows: 50, cwd: asked, env },
    )
    const seen = { text: "" }
    child.onData((data: string) => {
      if (!seen.text) step("small interface started")
      seen.text += data
    })
    // The replayed answer is on the screen once the interface has the session.
    const end = Date.now() + 24_000
    while (!seen.text.includes("answered-by-the-fake") && Date.now() < end) await Bun.sleep(50)
    if (!seen.text.includes("answered-by-the-fake")) {
      child.kill("SIGKILL")
      step("no answer on the screen")
      throw new Error(
        `Timed out waiting for the replayed answer: ${steps.join(", ")}.\nLast screen: ${seen.text.slice(-500)}\nserver: ${tool.output().slice(-3000)}`,
      )
    }
    step("text seen")
    await Bun.sleep(3_000)
    child.kill("SIGKILL")
    return { output: seen.text, started: started() }
  }
  return { asked, other, mini, stop }
}

describe.each([true, false])("mini for a session of another folder, with trust %p", (enabled) => {
  const open: Awaited<ReturnType<typeof elsewhere>>[] = []
  beforeAll(async () => void open.push(await elsewhere(enabled)))
  afterAll(async () => void (await open[0]?.stop()))
  test.each([[["--session", "SESSION"]], [["--session", "SESSION", "--fork"]]])(
    "loads only the folder of that session with %p",
    async (args) => {
      const { asked, other, mini } = open[0]!
      const it = await mini(args)
      expect(it.output).toContain("answered-by-the-fake")
      expect(it.started).toContain(other)
      expect(it.started).not.toContain(asked)
      if (enabled) expect(it.output).toContain(`settings of ${other} `)
      else expect(it.output).not.toContain("were not loaded")
    },
  )
})
