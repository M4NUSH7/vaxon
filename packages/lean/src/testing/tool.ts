export * as TestTool from "./tool.js"

import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { TestBlock } from "./block"

const cli = path.join(import.meta.dir, "../../../cli")
const password = "test-password"
/** Below the 30 seconds of a test, so that a command that hangs says how far it came. */
const RUN_LIMIT = 22_000
/** A turn that takes longer says where it stands: starting the tool, maybe twice, has used up time of the test before. */
const TURN_REPORT = 10_000

export interface Options {
  /** The user's settings file. */
  readonly settings?: unknown
  /** Files of the project by relative path, written before the start. */
  readonly files?: Readonly<Record<string, string>>
  /** Files below the user's settings folder by relative path. */
  readonly userFiles?: Readonly<Record<string, string>>
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Hosts outside this PC that the tool is expected to try. Any other one makes `end` and `stop` fail. */
  readonly blocked?: ReadonlyArray<string>
  /** Module loaded into the server before it starts, to put a stand-in in a feature's place. */
  readonly preload?: string
  /** Project settings load without a question unless this is true, so that a test can simply write them. */
  readonly trust?: boolean
  /** `home` of a tool that has ended, to start again with everything it kept. */
  readonly home?: string
}

export interface Tool {
  readonly home: string
  readonly project: string
  readonly url: string
  readonly password: string
  /** Calls the tool's web interface as a signed-in user and returns the JSON answer. */
  readonly api: (method: string, path: string, body?: unknown) => Promise<any>
  readonly createSession: (input?: Readonly<Record<string, unknown>>) => Promise<string>
  /** Sends a message and waits until the session is idle. */
  readonly prompt: (sessionID: string, text: string) => Promise<void>
  /** Runs a command line of the tool with the same folders. */
  readonly run: (args: ReadonlyArray<string>, milliseconds?: number) => Promise<{ code: number; text: string }>
  readonly output: () => string
  /** Hosts outside this PC that the tool or its children tried so far, once each. None of them was reached. */
  readonly blocked: () => ReadonlyArray<string>
  /** Ends the tool, keeps its folders and fails when it tried a host that `Options.blocked` does not name. */
  readonly end: () => Promise<void>
  /** The same as `end`, and removes the folders. */
  readonly stop: () => Promise<void>
}

/** Starts the real tool in folders of its own, outside every repository. It never sees the caller's keys or settings. */
export async function start(options: Options = {}): Promise<Tool> {
  const home = options.home ?? (await realpath(await mkdtemp(path.join(await root(), "vaxon-lean-"))))
  const project = path.join(home, "project")
  await mkdir(project, { recursive: true })
  await mkdir(path.join(home, "tmp"), { recursive: true })
  const block = await TestBlock.start(home)
  const env = {
    ...environment(home),
    ...block.env,
    VAXON_PASSWORD: password,
    // Not in the settings file: a test may bring its own and compare its text.
    ...(options.trust ? {} : { VAXON_CONFIG_CONTENT: '{"lean":{"trust":{"enabled":false}}}' }),
    ...options.env,
  }
  const config = path.join(home, ".config/vaxon")
  await Bun.write(path.join(config, "vaxon.jsonc"), JSON.stringify(options.settings ?? {}, null, 2))
  for (const [file, text] of Object.entries(options.userFiles ?? {})) await Bun.write(path.join(config, file), text)
  for (const [file, text] of Object.entries(options.files ?? {})) await Bun.write(path.join(project, file), text)

  const child = Bun.spawn([...command(block, options.preload), "serve", "--stdio", "--port", "0"], {
    cwd: project,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const seen = { text: "" }
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    for await (const chunk of stream) seen.text += decoder.decode(chunk, { stream: true })
  }
  const address = () => seen.text.match(/^\{"url":"([^"]+)"\}/m)?.[1]
  // A child that was killed has a signal and never an exit code.
  const running = () => child.exitCode === null && child.signalCode === null
  const until = async (milliseconds: number, done: () => unknown) => {
    const end = Date.now() + milliseconds
    while (!done() && running() && Date.now() < end) await Bun.sleep(25)
  }
  const end = async () => {
    await child.stdin.end()
    await until(10_000, () => false)
    if (running()) child.kill("SIGKILL")
    await child.exited
    TestBlock.refuseOthers(block.stop(), options.blocked)
  }
  const stop = async () => {
    const failure = await end().then(
      () => undefined,
      (error: unknown) => ({ error }),
    )
    await rm(home, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 })
    if (failure) throw failure.error
  }
  void collect(child.stderr)
  void collect(child.stdout)
  await until(60_000, address)
  const url = address()
  if (!url) {
    const reason = await stop().catch(String)
    throw new Error(`The tool did not start:\n${seen.text}\n${reason ?? ""}`)
  }
  const api = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(new URL(route, url), {
      method,
      headers: {
        authorization: `Basic ${btoa(`vaxon:${password}`)}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text}`)
    return text ? JSON.parse(text) : undefined
  }
  return {
    home,
    project,
    url,
    password,
    api,
    createSession: async (input = {}) =>
      (await api("POST", "/api/session", { location: { directory: project }, ...input })).data.id,
    prompt: async (sessionID, text) => {
      // Only says where a turn stands that takes long; the time limit of the test still decides.
      const late = setTimeout(async () => {
        const ask = (route: string) =>
          Promise.race([
            api("GET", route).then((found) => JSON.stringify(found).slice(-1500), String),
            Bun.sleep(3000).then(() => "no answer in 3 s"),
          ])
        const [session, messages] = await Promise.all([
          ask(`/api/session/${sessionID}`),
          ask(`/api/session/${sessionID}/message`),
        ])
        console.error(
          `A turn has not ended in ${TURN_REPORT / 1000} s.\nsession: ${session}\nmessages: ${messages}\nserver: ${seen.text.slice(-3000)}`,
        )
      }, TURN_REPORT)
      try {
        await api("POST", `/api/session/${sessionID}/prompt`, { text })
        await api("POST", `/api/experimental/session/${sessionID}/wait`)
      } finally {
        clearTimeout(late)
      }
    },
    run: async (args, milliseconds = RUN_LIMIT) => {
      const run = Bun.spawn([...command(block), ...args], {
        cwd: project,
        // A server that the command starts itself gets no flags from here: without these it sees the real network.
        env: { ...env, BUN_OPTIONS: inherited(flags(block)) },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const said = { out: "", err: "" }
      const read = async (stream: ReadableStream<Uint8Array>, name: "out" | "err") => {
        const decoder = new TextDecoder()
        for await (const chunk of stream) said[name] += decoder.decode(chunk, { stream: true })
      }
      const started = Date.now()
      const ended = await Promise.race([
        Promise.all([run.exited, read(run.stdout, "out"), read(run.stderr, "err")]),
        Bun.sleep(milliseconds),
      ])
      if (ended) return { code: ended[0], text: said.out + said.err }
      run.kill("SIGKILL")
      const seconds = ((Date.now() - started) / 1000).toFixed(1)
      throw new Error(
        `${args.join(" ")} did not end in ${seconds} s.\nstdout: ${said.out}\nstderr: ${said.err}\nserver: ${seen.text.slice(-3000)}`,
      )
    },
    output: () => seen.text,
    blocked: block.hosts,
    end,
    stop,
  }
}

function command(block: TestBlock.Block, preload?: string) {
  return [
    process.execPath,
    ...flags(block),
    ...(preload ? [`--preload=${preload}`] : []),
    "run",
    path.join(cli, "src/index.ts"),
  ]
}

function flags(block: TestBlock.Block) {
  return [
    // Bun resolves the package's own preload from the project, finds no node_modules there and downloads it.
    "--no-install",
    ...block.args,
    `--preload=${Bun.resolveSync("@opentui/solid/preload", cli)}`,
  ]
}

/** Bun splits this text at spaces and reads a backslash as an escape. */
function inherited(args: readonly string[]) {
  return args
    .map((arg) => arg.replaceAll("\\", "/"))
    .map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg))
    .join(" ")
}

/** Only what a process needs to start: no key and no setting of the caller gets in. */
function environment(home: string): Record<string, string | undefined> {
  const kept = ["PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "LANG"]
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => kept.includes(name.toUpperCase()))),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(os.tmpdir(), "vaxon-test-transpiler-cache"),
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
    VAXON_DISABLE_AUTOUPDATE: "true",
  }
}

/** A folder with no agent settings above it: the tool climbs through every parent and would load them. */
async function root() {
  const outside = process.platform === "win32" ? path.join(process.env.SystemDrive ?? "C:", "/vaxon-test") : "/tmp"
  const chosen = [os.tmpdir(), process.env.VAXON_TEST_ROOT ?? outside].find((folder) => !settingsAbove(folder))
  if (!chosen) throw new Error("Set VAXON_TEST_ROOT to a folder with no .agents, .claude or .vaxon above it.")
  await mkdir(chosen, { recursive: true })
  return chosen
}

function settingsAbove(folder: string): boolean {
  if ([".agents", ".claude", ".vaxon"].some((name) => existsSync(path.join(folder, name)))) return true
  return path.dirname(folder) !== folder && settingsAbove(path.dirname(folder))
}
