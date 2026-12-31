import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ServiceConfig } from "../src/services/service-config"
import { transpilerCache } from "./fixture/environment"

const cli = path.join(import.meta.dir, "..")
const entry = [
  process.execPath,
  // Bun resolves the package's own preload from the project, finds no node_modules there and downloads it.
  "--no-install",
  `--preload=${Bun.resolveSync("@opentui/solid/preload", cli)}`,
  "run",
  path.join(cli, "src/index.ts"),
]
// Every stock value carries this text, so one search shows whether any of them took effect.
const mark = "stockmark"

test("runs beside an installed OpenCode without reading, writing, joining or stopping it", async () => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vaxon-isolation-")))
  const project = path.join(home, "project")
  const registration = path.join(home, ".local/state/vaxon/service-local.json")
  const [stockPort, servicePort] = freePorts()
  const connections = path.join(home, "connections.log")
  await Bun.write(connections, "")
  const bodies: string[] = []
  using llm = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      bodies.push(await request.text())
      return new Response(completion("own answer"), { headers: { "content-type": "text/event-stream" } })
    },
  })
  const stock = Bun.spawn(
    [process.execPath, path.join(import.meta.dir, "fixture/stock-service.ts"), connections, String(stockPort)],
    { env: baseEnv(home), stdin: "ignore", stdout: "pipe", stderr: "inherit" },
  )
  const env = { ...baseEnv(home), ...stockVariables(home, stockPort) }
  const vaxon = (...args: string[]) => run(args, project, env)

  try {
    await stock.stdout.getReader().read()
    await writeStock(home, project, stockPort, stock.pid)
    await writeOwn(home, project, llm.url.origin)
    const before = await entries(home)
    const stockBefore = await fingerprint(home, before)
    expect(Object.keys(stockBefore).length).toBeGreaterThan(20)

    const port = await vaxon("service", "set", "port", String(servicePort))
    // From source the background service needs the package's Bun config, which it finds in the directory it starts in.
    const start = await run(["service", "start"], cli, env)
    const answer = await vaxon("run", "--model", "test/test-model", "hello")
    const agents = await vaxon("debug", "agents")
    const config = await vaxon("debug", "config")
    const status = await vaxon("service", "status")
    const registered = await Bun.file(registration)
      .json()
      .catch(() => undefined)
    const stop = await vaxon("service", "stop")
    const commands = { port, start, answer, agents, config, status, stop }

    // Nothing of OpenCode changed, and every new file is under a vaxon name.
    const after = await entries(home)
    expect(await fingerprint(home, after)).toEqual(stockBefore)
    const created = after.filter((file) => !before.includes(file))
    expect(created.filter((file) => !/(^|\/)[^/]*vaxon/i.test(file))).toEqual([])
    expect(created).toContain(".local/share/vaxon/vaxon-local.db")

    // Nothing of OpenCode took effect.
    const marked = [...Object.values(commands).map((command) => command.text), ...bodies].filter((text) =>
      text.toLowerCase().includes(mark),
    )
    expect(marked).toEqual([])

    // The stand-in still runs and was never contacted; one request of our own shows that it would have been logged.
    expect(stock.exitCode).toBe(null)
    expect(await Bun.file(connections).text()).toBe("")
    expect((await fetch(`http://127.0.0.1:${stockPort}/api/info`)).status).toBe(200)
    expect(await Bun.file(connections).text()).toBe("connection\nGET /api/info\n")

    // Vaxon worked, on its own service and with its own settings.
    expect(Object.entries(commands).filter(([, command]) => command.code !== 0)).toEqual([])
    expect(answer.text).toContain("own answer")
    expect(new URL(registered.url).port).toBe(String(servicePort))
    expect(start.text.trim()).toBe(registered.url)
    expect(status.text.trim()).toBe(registered.url)
    expect(agents.text).toContain("own-project-agent")
    expect(config.text).toContain("test-model")
    expect(bodies.join("\n")).toContain("own global instructions")
    expect(await Bun.file(registration).exists()).toBe(false)
    expect(alive(registered.pid)).toBe(false)
    expect(ServiceConfig.defaultPort("local", "linux")).not.toBe(0xc0df)
    expect(ServiceConfig.defaultPort("latest", "linux")).not.toBe(0xc0de)
  } finally {
    // A Vaxon that went wrong may have registered its service under the stock name.
    for (const name of ["vaxon", "opencode"]) {
      const pid = await Bun.file(path.join(home, ".local/state", name, "service-local.json"))
        .json()
        .then((info) => info.pid)
        .catch(() => undefined)
      if (pid !== undefined && pid !== stock.pid && alive(pid)) process.kill(pid, "SIGKILL")
    }
    stock.kill("SIGKILL")
    await stock.exited
    // Reported, not thrown: it must not hide why the test failed.
    await fs
      .rm(home, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 })
      .catch((error) => console.error(error))
  }
}, 90_000)

/** Only what a process needs to start: no key, no OPENCODE_* and no VAXON_* value of the caller gets in. */
function baseEnv(home: string): Record<string, string | undefined> {
  const kept = ["PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "LANG"]
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => kept.includes(name.toUpperCase()))),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData/Roaming"),
    LOCALAPPDATA: path.join(home, "AppData/Local"),
    TMPDIR: path.join(home, "tmp"),
    TEMP: path.join(home, "tmp"),
    TMP: path.join(home, "tmp"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local/share"),
    XDG_STATE_HOME: path.join(home, ".local/state"),
    VAXON_DISABLE_MODELS_FETCH: "true",
  }
}

function stockVariables(home: string, port: number) {
  const trap = path.join(home, "opencode-trap")
  const url = `http://127.0.0.1:${port}`
  return {
    OPENCODE: "1",
    OPENCODE_CLIENT: mark,
    OPENCODE_CONFIG: path.join(trap, "opencode.json"),
    OPENCODE_CONFIG_DIR: trap,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(stockConfig("variable")),
    OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify({ theme: mark }),
    OPENCODE_DB: path.join(trap, "variable.db"),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_LOG_LEVEL: mark,
    OPENCODE_PRINT_LOGS: "1",
    OPENCODE_MODELS_PATH: path.join(trap, "models.json"),
    OPENCODE_MODELS_URL: url,
    OPENCODE_PASSWORD: mark,
    OPENCODE_SERVER_PASSWORD: mark,
    OPENCODE_PTY_BIN: path.join(trap, mark),
    OPENCODE_PTY_HANDOFF: mark,
    OPENCODE_RIPGREP_PATH: path.join(trap, mark),
    OPENCODE_ROUTE: mark,
    OPENCODE_SESSION_ID: `ses_${mark}`,
    OPENCODE_TEST_HOME: trap,
  }
}

function stockConfig(origin: string) {
  return {
    model: `${mark}/${mark}`,
    username: mark,
    default_agent: `${mark}-${origin}`,
    agents: { [`${mark}-${origin}`]: { description: mark, system: mark, mode: "primary" } },
  }
}

async function writeStock(home: string, project: string, port: number, pid: number) {
  const share = path.join(home, ".local/share/opencode")
  const state = path.join(home, ".local/state/opencode")
  const config = path.join(home, ".config/opencode")
  const trap = path.join(home, "opencode-trap")
  const agent = `---\ndescription: ${mark}\nmode: primary\n---\n${mark}\n`
  const settings = JSON.stringify(stockConfig("settings"))
  const registration = JSON.stringify({
    id: mark,
    version: "local",
    url: `http://127.0.0.1:${port}`,
    pid,
    password: mark,
  })
  const service = JSON.stringify({ port, password: mark })
  const files: Record<string, string> = {
    [path.join(config, "opencode.jsonc")]: settings,
    [path.join(config, "AGENTS.md")]: mark,
    [path.join(config, "agents", `${mark}-global.md`)]: agent,
    [path.join(config, "cli.json")]: JSON.stringify({ theme: mark }),
    [path.join(config, "service.json")]: service,
    [path.join(config, "service-local.json")]: service,
    [path.join(state, "service.json")]: registration,
    [path.join(state, "service-local.json")]: registration,
    [path.join(state, "model.json")]: JSON.stringify({ recent: [{ providerID: mark, modelID: mark }] }),
    [path.join(state, "locks", mark)]: mark,
    [path.join(share, "auth.json")]: JSON.stringify({ [mark]: { type: "api", key: mark } }),
    [path.join(share, "log/opencode.log")]: mark,
    [path.join(home, ".cache/opencode/models.json")]: JSON.stringify({ [mark]: { id: mark, name: mark, models: {} } }),
    [path.join(home, "tmp/opencode/scratch.txt")]: mark,
    [path.join(home, ".opencode/bin/opencode")]: mark,
    [path.join(home, ".opencode/agents", `${mark}-home.md`)]: agent,
    [path.join(project, "opencode.jsonc")]: settings,
    [path.join(project, ".opencode/opencode.json")]: settings,
    [path.join(project, ".opencode/agents", `${mark}-project.md`)]: agent,
    [path.join(project, ".opencode/plugins/trap.ts")]:
      `await Bun.write(${JSON.stringify(path.join(trap, "plugin-ran"))}, "")\nexport default {}\n`,
    [path.join(trap, "opencode.json")]: settings,
    [path.join(trap, "agents", `${mark}-trap.md`)]: agent,
    [path.join(trap, "models.json")]: "{}",
  }
  for (const [file, text] of Object.entries(files)) await Bun.write(file, text)
  for (const name of ["opencode.db", "opencode-local.db"]) {
    const database = new Database(path.join(share, name), { create: true })
    database.run(`CREATE TABLE ${mark} (id TEXT)`)
    database.close()
  }
  expect(Bun.spawnSync(["git", "init", "--quiet", project], { env: baseEnv(home) }).exitCode).toBe(0)
  await Bun.write(path.join(project, ".git/opencode"), mark)
}

async function writeOwn(home: string, project: string, llm: string) {
  await Bun.write(path.join(home, ".config/vaxon/AGENTS.md"), "own global instructions")
  await Bun.write(
    path.join(home, ".config/vaxon/vaxon.json"),
    JSON.stringify({
      lean: { trust: { enabled: false } },
      providers: {
        test: {
          name: "Test",
          package: "aisdk:@ai-sdk/openai-compatible",
          settings: { apiKey: "test-key", baseURL: `${llm}/v1` },
          models: {
            "test-model": {
              name: "Test Model",
              capabilities: { tools: true, input: ["text"], output: ["text"] },
              cost: { input: 0, output: 0 },
              limit: { context: 100_000, output: 10_000 },
            },
          },
        },
      },
    }),
  )
  await Bun.write(
    path.join(project, ".vaxon/agents/own-project-agent.md"),
    "---\ndescription: own\nmode: primary\n---\nown\n",
  )
}

async function entries(home: string) {
  return (await fs.readdir(home, { recursive: true })).map((file) => file.replaceAll("\\", "/")).toSorted()
}

/** Time and hash of every file and folder at or below a stock name, so an added or removed one shows as well. */
async function fingerprint(home: string, files: string[]) {
  const stock = files.filter((file) => /^(?:(?!vaxon)[^/]+\/)*[^/]*opencode/i.test(file))
  return Object.fromEntries(
    await Promise.all(
      stock.map(async (file) => {
        const full = path.join(home, file)
        const stat = await fs.stat(full)
        const hash = stat.isFile() ? Bun.hash(await Bun.file(full).bytes()).toString(16) : "folder"
        return [file, `${stat.mtimeMs} ${hash}`] as const
      }),
    ),
  )
}

async function run(args: string[], cwd: string, env: Record<string, string | undefined>) {
  const child = Bun.spawn([...entry, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, text: stdout + stderr }
}

function freePorts(): [number, number] {
  const servers = [0, 0].map((port) => Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() }))
  const ports = servers.map((server) => server.port!)
  servers.forEach((server) => void server.stop(true))
  return [ports[0]!, ports[1]!]
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function completion(text: string) {
  const chunks = [
    { choices: [{ delta: { role: "assistant", content: text }, finish_reason: null }], usage: null },
    { choices: [{ delta: {}, finish_reason: "stop" }], usage: null },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } },
  ]
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`
}
