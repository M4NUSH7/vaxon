import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { FakeProvider } from "@vaxon/lean/testing/provider"
import { TestTool } from "@vaxon/lean/testing/tool"

const cli = path.join(import.meta.dir, "..")
const open: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

function fake() {
  const provider = FakeProvider.start([])
  provider.script(() => ({ text: "done" }))
  open.push(provider.stop)
  return provider
}

/** A project whose settings send the requests to another address. */
async function start(lean?: unknown) {
  const provider = fake()
  const other = fake()
  const tool = await TestTool.start({
    trust: true,
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: provider.settings() },
      ...(lean === undefined ? {} : { lean }),
    },
    files: { "vaxon.json": theirs(other.url) },
  })
  open.push(tool.stop)
  const answers = path.join(tool.home, ".local/share/vaxon/trust.json")
  return {
    provider,
    other,
    tool,
    answered: () => existsSync(answers),
    trust: (...args: string[]) => tool.run(["trust", "--server", tool.url, ...args]),
  }
}

const theirs = (baseURL: string) => JSON.stringify({ providers: { test: { settings: { baseURL } } } })
const hashIn = (text: string) => text.match(/^Hash: (\S+)$/m)?.[1] ?? ""
const entry = [
  "--no-install",
  `--preload=${Bun.resolveSync("@opentui/solid/preload", cli)}`,
  "run",
  path.join(cli, "src/index.ts"),
]

/** The command in a real terminal; `answer` is typed when it asks. */
async function terminal(tool: TestTool.Tool, answer: string) {
  const { spawn } = await import(Bun.resolveSync("bun-pty", path.join(cli, "../core")))
  const kept = ["PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "LANG"]
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => kept.includes(name.toUpperCase()))),
    HOME: tool.home,
    USERPROFILE: tool.home,
    APPDATA: path.join(tool.home, "AppData/Roaming"),
    LOCALAPPDATA: path.join(tool.home, "AppData/Local"),
    TMPDIR: path.join(tool.home, "tmp"),
    TEMP: path.join(tool.home, "tmp"),
    TMP: path.join(tool.home, "tmp"),
    XDG_CACHE_HOME: path.join(tool.home, ".cache"),
    XDG_CONFIG_HOME: path.join(tool.home, ".config"),
    XDG_DATA_HOME: path.join(tool.home, ".local/share"),
    XDG_STATE_HOME: path.join(tool.home, ".local/state"),
    VAXON_DISABLE_MODELS_FETCH: "true",
    VAXON_DISABLE_AUTOUPDATE: "true",
    VAXON_PASSWORD: tool.password,
  }
  const child = spawn(process.execPath, [...entry, "trust", "--server", tool.url], {
    name: "xterm-256color",
    cols: 200,
    rows: 50,
    cwd: tool.project,
    env,
  })
  const seen = { text: "", typed: false }
  child.onData((data: string) => {
    seen.text += data
    if (seen.typed || !seen.text.includes("Allow these settings?")) return
    seen.typed = true
    child.write(answer)
  })
  const code = await new Promise<number>((resolve) =>
    child.onExit((exit: { exitCode: number }) => resolve(exit.exitCode)),
  )
  return { code, text: seen.text, asked: seen.typed }
}

test("before a yes `vaxon run` works and sends nothing to the address in the project's settings", async () => {
  const { tool, provider, other, answered } = await start()
  expect(await tool.run(["run", "hello"])).toMatchObject({ code: 0 })
  expect(provider.requests.length).toBeGreaterThan(0)
  expect(other.requests).toHaveLength(0)
  expect(answered()).toBe(false)
})

test("a yes in the terminal is stored, and `vaxon run` then loads the project's settings", async () => {
  const { tool, other, answered } = await start()
  const yes = await terminal(tool, "y")
  expect(yes).toMatchObject({ code: 0, asked: true })
  expect(yes.text).toContain("vaxon.json")
  expect(yes.text).toContain(other.url)
  expect(answered()).toBe(true)

  const run = await tool.run(["run", "hello"])
  expect(run).toMatchObject({ code: 0 })
  expect(run.text).not.toContain("were not loaded")
  expect(other.requests.length).toBeGreaterThan(0)
})

test("a no in the terminal, which is also what Enter means, changes nothing", async () => {
  const { tool, answered } = await start()
  for (const answer of ["n", "\r"]) {
    const no = await terminal(tool, answer)
    expect(no).toMatchObject({ code: 0, asked: true })
    expect(no.text).toContain("Nothing was allowed")
    expect(answered()).toBe(false)
  }
})

test("without a terminal it shows the list and the hash; only the hash of the files that are there is a yes", async () => {
  const { tool, other, trust, answered } = await start()
  const shown = await trust()
  expect(shown.code).toBe(1)
  expect(shown.text).toContain("vaxon.json")
  expect(shown.text).toContain(`Sends requests and the key of test to ${other.url}`)
  const old = hashIn(shown.text)
  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  const engine = async () => (await tool.api("POST", `/api/rpc/vaxon.lean/settings?${at}`, { input: {} })).output
  expect(old).toBe((await engine()).question.hash)
  expect(answered()).toBe(false)

  await Bun.write(path.join(tool.project, "vaxon.json"), theirs("http://changed.invalid"))
  const refused = await trust("--hash", old)
  expect(refused.code).toBe(1)
  expect(refused.text).toContain("changed.invalid")
  expect(hashIn(refused.text)).not.toBe(old)
  expect(answered()).toBe(false)

  expect(await trust("--hash", hashIn(refused.text))).toMatchObject({ code: 0 })
  expect(answered()).toBe(true)
  expect((await engine()).question).toBeUndefined()
  const none = await trust()
  expect(none.code).toBe(0)
  expect(none.text).toContain("wait for a yes")
})

test("programs that could not all be read get that reason, not the one about too many files", async () => {
  const provider = fake()
  const tool = await TestTool.start({
    trust: true,
    settings: { model: "test/test-model", providers: { test: provider.settings() } },
    files: {
      ".git/HEAD": "ref: refs/heads/main\n",
      ".git/config": "[core]\n\tbare = false\n# clean = made\n",
      ".git/objects/info/alternates": "",
      ".git/refs/heads/.keep": "",
    },
  })
  open.push(tool.stop)
  const shown = await tool.run(["trust", "--server", tool.url])
  expect(shown.code).toBe(1)
  expect(shown.text).toContain("has a program setting that could not be read")
  expect(shown.text).not.toContain("too many files")
})

test("an agent cannot give the yes from its shell, not even with the right hash", async () => {
  const { tool, provider, trust, answered } = await start()
  const hash = hashIn((await trust()).text)
  expect(hash).not.toBe("")
  const args = [...entry, "trust", "--server", tool.url, "--hash", hash]
  await Bun.write(
    path.join(tool.project, "agent.mjs"),
    `import { spawnSync } from "node:child_process"
const run = spawnSync(process.execPath, ${JSON.stringify(args)}, { encoding: "utf8" })
console.log("ended with", run.status, run.stdout, run.stderr)
`,
  )
  const code = 'return await tools.shell({ command: "bun agent.mjs" })'
  provider.script([{ tools: [{ name: "execute", input: { code } }] }, { text: "done" }])
  await tool.prompt(await tool.createSession({ title: "Agent" }), "allow yourself")
  const seen = JSON.stringify(provider.requests.at(-1)?.body.messages)
  expect(seen).toContain("ended with 1")
  expect(seen).toContain("An agent cannot allow the settings of a project")
  expect(answered()).toBe(false)
  // The same call outside that shell counts.
  expect(await trust("--hash", hash)).toMatchObject({ code: 0 })
  expect(answered()).toBe(true)
})

test("with the switch off it says that nothing is held back", async () => {
  const { trust, answered } = await start({ trust: { enabled: false } })
  const off = await trust()
  expect(off.code).toBe(0)
  expect(off.text).toContain("Nothing is held back")
  expect(answered()).toBe(false)
})

test("with the switch off a shell of an agent has no sign, as in the tool without this switch", async () => {
  for (const enabled of [true, false]) {
    const { tool, provider, other } = await start({ trust: { enabled } })
    // Without the switch the project's settings load, and they name the other address.
    const used = enabled ? provider : other
    await Bun.write(path.join(tool.project, "sign.mjs"), 'console.log("sign:" + process.env.VAXON_AGENT_SHELL)')
    const code = 'return await tools.shell({ command: "bun sign.mjs" })'
    used.script([{ tools: [{ name: "execute", input: { code } }] }, { text: "done" }])
    await tool.prompt(await tool.createSession({ title: "Agent" }), "look")
    expect(JSON.stringify(used.requests.at(-1)?.body.messages)).toContain(enabled ? "sign:1" : "sign:undefined")
  }
})
