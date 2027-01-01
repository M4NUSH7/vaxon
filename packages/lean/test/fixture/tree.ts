import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { TestBlock } from "../../src/testing/block"
import type { TestTool } from "../../src/testing/tool"

/** Another source tree of the same tool, and the names that differ there. */
export interface Tree {
  readonly folder: string
  /** Start of its environment variables, such as `OPENCODE_`. */
  readonly variables: string
  /** Its folder below the settings folder, its settings file without `.jsonc`, its project folder without the dot, and its sign-in name. */
  readonly name: string
}

type Tool = Pick<TestTool.Tool, "home" | "project" | "api" | "createSession" | "prompt" | "stop">

/** Starts the tool of another tree as `TestTool` starts ours. Every folder it may write to is below `home`. */
export async function startTree(tree: Tree, options: TestTool.Options): Promise<Tool> {
  await refuseManaged(tree.name)
  const home = await realpath(await mkdtemp(path.join(await root(tree.name), "vaxon-tree-")))
  const project = path.join(home, "project")
  const config = path.join(home, ".config", tree.name)
  const password = "test-password"
  await mkdir(path.join(home, "tmp"), { recursive: true })
  await Bun.write(path.join(config, `${tree.name}.jsonc`), JSON.stringify(options.settings ?? {}, null, 2))
  for (const [file, text] of Object.entries(options.files ?? {})) await Bun.write(path.join(project, file), text)

  const block = await TestBlock.start(home)
  const cli = path.join(tree.folder, "packages/cli")
  const child = Bun.spawn(
    [
      process.execPath,
      // Without it Bun would download what it does not find from the project folder.
      "--no-install",
      ...block.args,
      `--preload=${Bun.resolveSync("@opentui/solid/preload", cli)}`,
      "run",
      path.join(cli, "src/index.ts"),
      "serve",
      "--stdio",
      "--port",
      "0",
    ],
    {
      cwd: project,
      env: {
        ...environment(home, tree.variables),
        ...block.env,
        [`${tree.variables}PASSWORD`]: password,
        ...options.env,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const seen = { text: "" }
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    for await (const chunk of stream) seen.text += decoder.decode(chunk, { stream: true })
  }
  void collect(child.stdout)
  void collect(child.stderr)
  const stop = async () => {
    await child.stdin.end()
    await Promise.race([child.exited, Bun.sleep(10_000)])
    if (child.exitCode === null) child.kill("SIGKILL")
    await child.exited
    const tried = block.stop()
    await rm(home, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 })
    TestBlock.refuseOthers(tried, options.blocked)
  }
  const address = () => seen.text.match(/^\{"url":"([^"]+)"\}/m)?.[1]
  const end = Date.now() + 60_000
  const running = () => child.exitCode === null && child.signalCode === null
  while (!address() && running() && Date.now() < end) await Bun.sleep(25)
  const url = address()
  if (!url) {
    const reason = await stop().catch(String)
    throw new Error(`The tool of the other tree did not start:\n${seen.text}\n${reason ?? ""}`)
  }
  const api = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(new URL(route, url), {
      method,
      headers: { authorization: `Basic ${btoa(`${tree.name}:${password}`)}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text}`)
    return text ? JSON.parse(text) : undefined
  }
  return {
    home,
    project,
    api,
    createSession: async (input = {}) =>
      (await api("POST", "/api/session", { location: { directory: project }, ...input })).data.id,
    prompt: async (sessionID, text) => {
      await api("POST", `/api/session/${sessionID}/prompt`, { text })
      await api("POST", `/api/experimental/session/${sessionID}/wait`)
    },
    stop,
  }
}

/** Only what a process needs to start, and folders below `home`. */
function environment(home: string, variables: string): Record<string, string | undefined> {
  const kept = ["PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "LANG"]
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => kept.includes(name.toUpperCase()))),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(home, "tmp/transpiler-cache"),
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
    [`${variables}DISABLE_MODELS_FETCH`]: "true",
    [`${variables}DISABLE_AUTOUPDATE`]: "true",
  }
}

/** Settings of the administrator apply to every start and cannot be switched off, so a recording would hold them. */
async function refuseManaged(name: string) {
  const folder = {
    win32: `${process.env.SystemDrive ?? "C:"}/ProgramData/${name}`,
    darwin: `/Library/Application Support/${name}`,
  }[process.platform as string]
  const found = existsSync(folder ?? `/etc/${name}`)
  const key =
    process.platform === "win32" && Bun.spawnSync(["reg", "query", `HKLM\\SOFTWARE\\Policies\\${name}`]).success
  if (found || key) throw new Error(`This PC has administrator settings for ${name}: record on another one.`)
}

/** A folder with no agent settings above it: the tool climbs through every parent and would load them. */
async function root(name: string) {
  const outside = process.platform === "win32" ? path.join(process.env.SystemDrive ?? "C:", "/vaxon-test") : "/tmp"
  const names = [".git", ".agents", ".claude", `.${name}`, `${name}.json`, `${name}.jsonc`]
  const clean = (folder: string): boolean =>
    !names.some((entry) => existsSync(path.join(folder, entry))) &&
    (path.dirname(folder) === folder || clean(path.dirname(folder)))
  const chosen = [os.tmpdir(), process.env.VAXON_TEST_ROOT ?? outside].find(clean)
  if (!chosen) throw new Error(`Set VAXON_TEST_ROOT to a folder with none of ${names.join(", ")} above it.`)
  await mkdir(chosen, { recursive: true })
  return chosen
}
