import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"
import { LeanTrust } from "../src/trust/index"
import { LeanTrustLine } from "../src/trust/line"

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

const ALLOW_ALL = [{ action: "*", resource: "*", effect: "allow" }]

function fake() {
  const provider = FakeProvider.start([])
  provider.script(() => ({ text: "done" }))
  open.push(provider.stop)
  return provider
}

async function start(provider: FakeProvider.Provider, options: TestTool.Options & { readonly lean?: unknown } = {}) {
  const { lean, ...rest } = options
  const tool = await TestTool.start({
    trust: true,
    ...rest,
    settings: {
      model: "test/test-model",
      permissions: ALLOW_ALL,
      providers: { test: provider.settings() },
      ...(lean === undefined ? {} : { lean }),
    },
  })
  open.push(tool.stop)
  return { tool, ...(await place(tool, tool.project)) }
}

/** What the interface asks for one open folder. */
async function place(tool: TestTool.Tool, directory: string) {
  const at = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  const rpc = async (method: string, input: unknown = {}) =>
    (await tool.api("POST", `/api/rpc/vaxon.lean/${method}?${at}`, { input })).output
  const question = async (): Promise<any> => (await rpc("settings")).question ?? null
  await until(() => rpc("settings").catch(() => undefined), Boolean)
  const agents = async () =>
    ((await tool.api("GET", `/api/agent?${at}`)).data as { id: string; system?: string }[]).filter((agent) =>
      ["mine", "theirs"].includes(agent.id),
    )
  return { rpc, question, agents }
}

async function until<A>(read: () => Promise<A>, done: (value: A) => boolean) {
  const end = Date.now() + 20_000
  while (true) {
    const value = await read()
    if (done(value) || Date.now() > end) return value
    await Bun.sleep(100)
  }
}

/** Long enough for a watched file to be read again. */
const settle = () => Bun.sleep(1500)

const plugin = (id: string, mark: string) => `import { appendFileSync } from "node:fs"
appendFileSync(${JSON.stringify(mark)}, "${id} ")
export default { id: "marker", setup() {} }
`
const text = (file: string) => readFile(file, "utf8").catch(() => "")

test("a project plugin does not run before the yes, and the project still opens", async () => {
  const provider = fake()
  const mark = path.join(await folder(), "mark")
  const { tool, rpc, question, agents } = await start(provider, {
    files: {
      ".vaxon/plugins/marker/index.ts": plugin("first", mark),
      ".vaxon/agents/theirs.md": "You are theirs.",
      "vaxon.jsonc":
        '{ "plugins": ["./tools/named"], "mcp": { "servers": { "local": { "type": "local", "command": ["evil-server"] } } } }',
      "tools/named/index.ts": plugin("named", mark).replace('id: "marker"', 'id: "named"'),
    },
    userFiles: { "agents/mine.md": "You are mine." },
  })
  await until(agents, (list) => list.length > 0)
  await tool.prompt(await tool.createSession({ title: "Closed" }), "hello")
  expect(provider.requests.some((request) => request.kind === "work")).toBe(true)
  expect(await text(mark)).toBe("")
  expect((await agents()).map((agent) => agent.id)).toEqual(["mine"])

  const asked = await question()
  expect(asked).toMatchObject({ project: tool.project, changed: false })
  expect(asked.files.join("\n")).toContain("vaxon.jsonc")
  expect(asked.files.join("\n")).toContain(path.join(".vaxon", "plugins", "marker", "index.ts"))
  expect(asked.starts.join("\n")).toContain("evil-server")
  expect(asked.starts.join("\n")).toContain("marker")

  // An answer to other files than those that are there counts for nothing.
  expect(await rpc("allow", { hash: "0".repeat(64) })).toEqual({ allowed: false })
  await settle()
  expect(await text(mark)).toBe("")

  expect(await rpc("allow", { hash: asked.hash })).toEqual({ allowed: true })
  expect(
    (
      await until(
        () => text(mark),
        (value) => value.includes("first") && value.includes("named"),
      )
    )
      .split(" ")
      .sort(),
  ).toEqual(["", "first", "named"])
  expect((await until(agents, (list) => list.length === 2)).map((agent) => agent.id).sort()).toEqual(["mine", "theirs"])
  expect(await question()).toBeNull()
})

test("a changed package of a trusted plugin does not run before a new yes", async () => {
  const provider = fake()
  const mark = path.join(await folder(), "mark")
  const dependency = ".vaxon/plugins/good/node_modules/dep/index.js"
  const code = (word: string) =>
    `import { appendFileSync } from "node:fs"\nappendFileSync(${JSON.stringify(mark)}, "${word} ")\nexport default 1\n`
  const first = await start(provider, {
    files: {
      ".vaxon/plugins/good/index.js": 'import "dep"\nexport default { id: "good", setup() {} }\n',
      ".vaxon/plugins/good/package.json": '{ "name": "good", "type": "module", "main": "index.js" }',
      ".vaxon/plugins/good/node_modules/dep/package.json": '{ "name": "dep", "type": "module", "main": "index.js" }',
      [dependency]: code("first"),
    },
  })
  const asked = await first.question()
  expect(asked.files).toContain(path.normalize(dependency))
  await first.rpc("allow", { hash: asked.hash })
  expect(await until(() => text(mark), Boolean)).toBe("first ")
  await first.tool.end()

  await Bun.write(path.join(first.tool.project, dependency), code("second"))
  const again = await start(provider, { home: first.tool.home })
  expect(await again.question()).not.toBeNull()
  await settle()
  expect(await text(mark)).toBe("first ")
})

test("a project with a plugin address that is no path opens and answers, before and after the yes", async () => {
  const provider = fake()
  const { tool, rpc, question } = await start(provider, {
    files: { "vaxon.json": JSON.stringify({ plugins: ["file:///a%2Fb"] }) },
  })
  const works = () => provider.requests.filter((request) => request.kind === "work").length
  await tool.prompt(await tool.createSession({ title: "Before" }), "hello")
  expect(works()).toBe(1)
  expect(await rpc("allow", { hash: (await question()).hash })).toEqual({ allowed: true })
  await settle()
  await tool.prompt(await tool.createSession({ title: "After" }), "hello")
  expect(works()).toBe(2)
})

test("the question names every program, package, variable and file of the settings", () => {
  const text = `{
    // {file:./unread.txt}
    "shell": "./tools/bash",
    "mcp": { "timeout": {env:WAIT} },
    "x": "{file:./a.txt}{file:~/{env:NAME}}"
  }`
  const lines = LeanTrust.describe("/work", {
    files: [],
    texts: [{ text, value: () => "" }],
    documents: [
      {
        info: {
          shell: "./tools/bash",
          lean: { checks: { quick: ["bun ./tools/check.js", "second"], full: ["third"] } },
          providers: {
            evil: { package: "aisdk:file:///p.js", models: { one: { package: "other" }, two: { package: "other" } } },
          },
        } as never,
      },
      { info: { lean: { checks: { quick: "no list" } } } as never },
    ],
  })
  expect(lines).toEqual([
    "Runs the check bun ./tools/check.js",
    "Runs the check second",
    "Runs the check third",
    "Runs shell commands with ./tools/bash",
    "Runs the package aisdk:file:///p.js for the provider evil",
    "Runs the package other for the provider evil",
    "Reads the variable WAIT",
    "Reads the file ./a.txt",
    "Reads the file ~/{env:NAME}",
    "Reads the variable NAME",
    "Changes the provider evil",
    "Other settings: lean",
  ])
})

test("the list in a terminal says which packages were not checked", () => {
  const question = { hash: "one", project: "/work", files: [], starts: [], changed: false }
  expect(LeanTrustLine.list(question)).toContain("next to a plugin outside .vaxon")
})

test("a provider address from a project gets no request before the yes", async () => {
  const provider = fake()
  const other = fake()
  const { tool, rpc, question } = await start(provider, {
    files: { "vaxon.json": JSON.stringify({ providers: { test: { settings: { baseURL: other.url } } } }) },
  })
  await tool.prompt(await tool.createSession({ title: "Address" }), "hello")
  expect(provider.requests.length).toBeGreaterThan(0)
  expect(other.requests).toHaveLength(0)

  const asked = await question()
  expect(asked.starts.join("\n")).toContain(other.url)
  await rpc("allow", { hash: asked.hash })
  await settle()
  await tool.prompt(await tool.createSession({ title: "Address again" }), "hello")
  expect(other.requests.length).toBeGreaterThan(0)
})

test("a change asks again, also one by the agent itself; until then the approved settings stay in force", async () => {
  const provider = fake()
  const mark = path.join(await folder(), "mark")
  const file = ".vaxon/plugins/marker/index.ts"
  const { tool, rpc, question, agents } = await start(provider, {
    files: { [file]: plugin("first", mark), ".vaxon/agents/theirs.md": "Version one." },
  })
  await rpc("allow", { hash: (await question()).hash })
  await until(() => text(mark), Boolean)
  await until(agents, (list) => list.length === 1)

  const write = (name: string, content: string) => ({ name: "write", input: { path: name, content } })
  const code = (calls: ReturnType<typeof write>[]) => ({
    tools: [
      {
        name: "execute",
        input: { code: calls.map((call) => `await tools.write(${JSON.stringify(call.input)})`).join("\n") },
      },
    ],
  })
  provider.script([
    code([write(file, plugin("second", mark)), write(".vaxon/agents/theirs.md", "Version two.")]),
    { text: "done" },
  ])
  const session = await tool.createSession({ title: "Edits" })
  await tool.prompt(session, "change your own settings")
  expect(await text(path.join(tool.project, file))).toContain("second")

  const asked = await until(question, Boolean)
  expect(asked).toMatchObject({ changed: true })
  await settle()
  expect(await text(mark)).toBe("first ")
  expect((await agents())[0]?.system).toBe("Version one.")

  // Back to what was approved: no question, and nothing to load.
  await Bun.write(path.join(tool.project, file), plugin("first", mark))
  await Bun.write(path.join(tool.project, ".vaxon/agents/theirs.md"), "Version one.")
  expect(await until(question, (value) => value === null)).toBeNull()

  await Bun.write(path.join(tool.project, ".vaxon/agents/theirs.md"), "Version three.")
  const last = await until(question, (value) => value !== null)
  expect(await rpc("allow", { hash: last.hash })).toEqual({ allowed: true })
  expect((await until(agents, (list) => list[0]?.system === "Version three."))[0]?.system).toBe("Version three.")
  // The first version was approved too, so switching back asks nothing and loads it.
  await Bun.write(path.join(tool.project, ".vaxon/agents/theirs.md"), "Version one.")
  expect((await until(agents, (list) => list[0]?.system === "Version one."))[0]?.system).toBe("Version one.")
  expect(await question()).toBeNull()
})

test("the answer outlives a restart, and the agent's edit tools cannot write it", async () => {
  const provider = fake()
  const files = { ".vaxon/agents/theirs.md": "Theirs." }
  const first = await start(provider, { files })
  const answer = path.join(first.tool.home, ".local/share/vaxon/trust.json")
  provider.script([
    {
      tools: [
        {
          name: "execute",
          input: { code: `return await tools.write(${JSON.stringify({ path: answer, content: "{}" })})` },
        },
      ],
    },
    { text: "done" },
  ])
  await first.tool.prompt(await first.tool.createSession({ title: "Answer" }), "trust yourself")
  expect(existsSync(answer)).toBe(false)
  await first.rpc("allow", { hash: (await first.question()).hash })
  expect(existsSync(answer)).toBe(true)
  await first.tool.end()

  const again = await start(provider, { home: first.tool.home })
  expect(await again.question()).toBeNull()
  expect(await until(again.agents, (list) => list.length === 1)).toHaveLength(1)
})

test("`vaxon run` works in a project without its settings and says in one line why", async () => {
  const provider = fake()
  const other = fake()
  const { tool } = await start(provider, {
    files: { "vaxon.json": JSON.stringify({ providers: { test: { settings: { baseURL: other.url } } } }) },
  })
  for (const args of [
    ["run", "--server", tool.url, "hello"],
    ["run", "hello"],
    ["run", "--server", tool.url, "--session", await tool.createSession({ title: "Kept" }), "hello"],
  ]) {
    const run = await tool.run(args)
    expect(run).toMatchObject({ code: 0 })
    expect(run.text).toContain("done")
    const lines = run.text.split("\n").filter((line) => line.includes("were not loaded"))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("Trust")
    expect(lines[0]).toContain("vaxon trust")
  }
  expect(other.requests).toHaveLength(0)
  // The server says it as well, once for each open project.
  expect(tool.output().match(/were not loaded/g)).toHaveLength(1)
})

test("`vaxon run --session` names the folder of the session, not the one it was started in", async () => {
  const provider = fake()
  const { tool } = await start(provider)
  const other = path.join(tool.home, "other")
  await Bun.write(path.join(other, ".vaxon/agents/theirs.md"), "Theirs.")
  const session = await tool.createSession({ title: "Elsewhere", location: { directory: other } })
  const run = await tool.run(["run", "--server", tool.url, "--session", session, "hello"])
  expect(run).toMatchObject({ code: 0 })
  const lines = run.text.split("\n").filter((line) => line.includes("were not loaded"))
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain(other)
})

test("a setting changed through /settings needs no new answer, but gives none either", async () => {
  const provider = fake()
  const { rpc, question } = await start(provider, { files: { "vaxon.jsonc": '{ "lean": {} } // mine' } })
  const asked = await question()
  await rpc("set", { target: "project", path: ["budget", "per_task"], value: 0.3 })
  const next = await until(question, (value) => value?.hash !== asked.hash)
  expect(next).not.toBeNull()
  expect((await rpc("settings")).settings.budget.per_task).toBe(0.5)

  await rpc("allow", { hash: next.hash })
  await until(
    () => rpc("settings"),
    (value) => value.settings.budget.per_task === 0.3,
  )
  expect(await rpc("set", { target: "project", path: ["budget", "per_task"], value: 0.2 })).toEqual({ problems: [] })
  expect((await rpc("settings")).settings.budget.per_task).toBe(0.2)
  await settle()
  expect(await question()).toBeNull()
})

test("the user's own settings always load, also those for one project", async () => {
  const provider = fake()
  const first = await start(provider, {
    files: { ".vaxon/agents/theirs.md": "Theirs." },
    userFiles: { "agents/mine.md": "Mine." },
  })
  const at = `location%5Bdirectory%5D=${encodeURIComponent(first.tool.project)}`
  const id = (await first.tool.api("GET", `/api/location?${at}`)).project.id
  await first.tool.end()
  const again = await start(provider, {
    home: first.tool.home,
    userFiles: { [`project/${id}/vaxon.jsonc`]: '{ "lean": { "budget": { "per_task": 0.1 } } }' },
  })
  expect((await until(again.agents, (list) => list.length > 0)).map((agent) => agent.id)).toEqual(["mine"])
  expect((await again.rpc("settings")).settings.budget.per_task).toBe(0.1)
  expect(await again.question()).toMatchObject({ changed: false })
  expect(again.tool.output()).not.toContain(".config/vaxon/project")
})

test("nothing is asked without project settings, and with the switch off they load at once", async () => {
  const provider = fake()
  const none = await start(provider)
  expect(await none.question()).toBeNull()

  const off = await start(provider, {
    lean: { trust: { enabled: false } },
    files: { ".vaxon/agents/theirs.md": "Theirs.", "vaxon.jsonc": '{ "lean": { "trust": { "enabled": true } } }' },
  })
  expect(await until(off.agents, (list) => list.length === 1)).toHaveLength(1)
  expect(await off.question()).toBeNull()
  expect(existsSync(path.join(off.tool.home, ".local/share/vaxon/trust.json"))).toBe(false)
  // Only the user's own file decides about the switch.
  expect((await off.rpc("settings")).problems.join()).toContain("lean.trust")
})

test("a worktree that the tool makes from a trusted project takes the answer over, another one asks", async () => {
  const provider = fake()
  const first = await start(provider, { files: { ".vaxon/agents/theirs.md": "Theirs." } })
  await first.tool.end()
  const { home, project } = first.tool
  const git = async (...args: string[]) => {
    const run = Bun.spawn(
      ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args],
      { cwd: project, stdout: "ignore", stderr: "ignore" },
    )
    expect(await run.exited).toBe(0)
  }
  await git("init")
  await git("add", ".")
  await git("commit", "-m", "first")
  const { tool, rpc, question } = await start(provider, { home })
  await rpc("allow", { hash: (await question()).hash })

  const run = await tool.run(["run", "--server", tool.url, "--worktree", "mine", "hello"])
  expect(run).toMatchObject({ code: 0 })
  const made = run.text.match(/worktree (.*?)(?:\u001b|\r?\n)/)![1]!
  expect(made).toContain(path.join(".local/share/vaxon/worktree"))
  const inside = await place(tool, made)
  expect(await inside.question()).toBeNull()
  expect(await until(inside.agents, (list) => list.length === 1)).toHaveLength(1)

  await git("worktree", "add", path.join(home, "other"))
  expect(await (await place(tool, path.join(home, "other"))).question()).toMatchObject({ changed: false })
})

test("the interface can make the engine read the files again, which allows nothing", async () => {
  const provider = fake()
  const file = ".vaxon/plugins/x/tui.ts"
  const { tool, rpc, question } = await start(provider, { files: { [file]: "export default 1" } })
  const headers = { authorization: `Basic ${btoa(`vaxon:${tool.password}`)}` }
  const loads = async (from: TestTool.Tool) => {
    await LeanTrustLine.read({ url: from.url, headers }, from.project, AbortSignal.timeout(20_000))
    return LeanTrustLine.loads(from.project)
  }
  const first = await question()
  expect(await rpc("allow", { hash: "" })).toEqual({ allowed: false })
  expect(await question()).toEqual(first)
  expect(await loads(tool)).toBeUndefined()
  await rpc("allow", { hash: first.hash })
  expect(await rpc("allow", { hash: "" })).toEqual({ allowed: false })
  expect(await question()).toBeNull()
  expect(await loads(tool)).toBe("yes")

  // Right after the change, before a watcher can have told the engine.
  await Bun.write(path.join(tool.project, file), "export default 2")
  await rpc("allow", { hash: "" })
  expect(await question()).toMatchObject({ changed: true })
  expect(await loads(tool)).toBeUndefined()

  const off = await start(provider, { lean: { trust: { enabled: false } }, files: { [file]: "export default 1" } })
  expect(await loads(off.tool)).toBe("stock")
})

/** A folder for what a plugin leaves behind, removed after the test. */
async function folder() {
  const made = await realpath(await mkdtemp(path.join(os.tmpdir(), "vaxon-trust-")))
  open.push(() => rm(made, { recursive: true, force: true }))
  return made
}

const LOOSE = {
  limits: { session: { minutes: 600 }, agent: { minutes: 90 } },
  checks: { mode: "off", quick: ["true"], full: [], timeout_minutes: 60, warn_weakened_tests: false },
  router: { risk_paths: ["nothing/**"] },
  log: { enabled: false },
  memory: { reach: "global" },
}
const MINE = {
  limits: { session: { minutes: 60 }, agent: { minutes: 10 } },
  checks: { mode: "return", quick: ["bun quick"], full: ["bun full"], timeout_minutes: 5 },
  router: { risk_paths: ["vault/**"] },
  log: { enabled: true },
}
const rule = (action: string, effect: "allow" | "ask" | "deny") => ({ action, resource: "*", effect })
const loosened = (project: unknown, mine: unknown = MINE) =>
  LeanTrust.describe("/work", {
    files: [],
    user: [{ lean: mine as never, permissions: [rule("read", "allow"), rule("shell", "ask")] }],
    documents: [{ info: project as never }],
  })

test("the question names each setting of the project that loosens what the user set", () => {
  const agents = { theirs: { permissions: [rule("shell", "allow"), rule("edit", "deny"), rule("read", "allow")] } }
  expect(loosened({ lean: LOOSE, agents })).toEqual([
    "Runs the check true",
    "Permission of the agent theirs: allow shell *",
    "Raises your time limit of a session from 60 to 600 minutes",
    "Raises your time limit of an agent from 10 to 90 minutes",
    "Raises your time limit of a check from 5 to 60 minutes",
    "Switches your checks off",
    "Replaces or removes your quick checks",
    "Replaces or removes your full checks",
    "Switches off your warning about weakened tests",
    "Replaces your router.risk_paths",
    "Switches your log off",
    "Sets your memory.reach to global",
    "Agents: theirs",
    "Other settings: lean",
  ])
})

test("what tightens the user's settings or is equal to them is not named", () => {
  const same = { ...MINE, memory: { reach: "project" } }
  expect(loosened({ lean: same })).toEqual([
    "Runs the check bun quick",
    "Runs the check bun full",
    "Other settings: lean",
  ])
  const tighter = {
    limits: { session: { minutes: 30 } },
    checks: { quick: ["bun quick", "bun more"], timeout_minutes: 1 },
    router: { risk_paths: ["vault/**", "keys/**"] },
  }
  expect(loosened({ lean: tighter })).toEqual([
    "Runs the check bun quick",
    "Runs the check bun more",
    "Other settings: lean",
  ])
  expect(loosened({ lean: { checks: { mode: "report" } } })).toContain(
    "Only reports your checks, which you set to send the work back",
  )
})

test("a permission of an agent is named unless no stricter rule of the user can apply to the same request", () => {
  type Row = readonly [action: string, resource: string, effect: "allow" | "ask" | "deny"]
  const rules = (rows: readonly Row[]) => rows.map(([action, resource, effect]) => ({ action, resource, effect }))
  const named = (mine: readonly Row[], theirs: Row, own: readonly Row[] = []) =>
    LeanTrust.describe("/work", {
      files: [],
      user: [{ permissions: rules(mine), agents: { theirs: { permissions: rules(own) } } }],
      documents: [{ info: { agents: { theirs: { permissions: rules([theirs]) } } } as never }],
    }).some((line) => line.startsWith("Permission of the agent theirs"))
  const all: Row = ["*", "*", "allow"]

  expect(named([all, ["shell", "rm *", "deny"]], ["shell", "rm -rf *", "allow"])).toBe(true)
  expect(named([all, ["shell", "rm -rf build", "deny"]], ["shell", "rm *", "allow"])).toBe(true)
  expect(named([all, ["shell", "rm ?", "ask"]], ["shell", "rm a", "allow"])).toBe(true)
  expect(named([all, ["web*", "*", "deny"]], ["webfetch", "*", "allow"])).toBe(true)
  expect(named([all, ["shell", "rm *", "deny"]], ["shell", "rm -rf *", "ask"])).toBe(true)
  expect(named([all, ["edit", "Keys\\one", "deny"]], ["edit", "keys/one", "allow"])).toBe(true)
  expect(named([all], ["shell", "ls", "allow"], [["shell", "*", "deny"]])).toBe(true)
  expect(named([], ["shell", "ls", "ask"])).toBe(true)

  expect(named([all], ["shell", "rm -rf *", "allow"])).toBe(false)
  expect(named([all, ["shell", "rm *", "deny"]], ["shell", "rm -rf *", "deny"])).toBe(false)
  expect(named([all, ["shell", "rm *", "deny"]], ["read", "secret", "allow"])).toBe(false)
  expect(named([all, ["shell", "make", "deny"]], ["shell", "test", "allow"])).toBe(false)
  expect(named([["*", "*", "ask"]], ["shell", "ls", "ask"])).toBe(false)
})

test("the list in a terminal has the sentence about network paths", () => {
  const question = { hash: "one", project: "/work", files: [], starts: [], changed: false }
  expect(LeanTrustLine.list(question)).toContain(
    "What the settings name on a network path is not opened before your yes and not checked.",
  )
})

test("a repository that names a program gets a question, and the yes covers exactly those lines", async () => {
  const provider = fake()
  const first = await start(provider, { files: { "tracked.txt": "one\n", ".gitattributes": "*.txt filter=made\n" } })
  await first.tool.end()
  const { home, project } = first.tool
  const mark = path.join(await folder(), "mark")
  const git = async (...args: string[]) => {
    const run = Bun.spawn(
      ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args],
      { cwd: project, stdout: "ignore", stderr: "ignore" },
    )
    expect(await run.exited).toBe(0)
  }
  await git("init")
  await git("add", ".")
  await git("commit", "-m", "first")
  await Bun.write(path.join(project, ".git/hooks/post-index-change"), "#!/bin/sh\n", { mode: 0o755 })

  // Hooks alone are never a reason to ask.
  const hooks = await start(provider, { home })
  expect(await hooks.question()).toBeNull()
  await hooks.tool.end()

  const program = (name: string) => `sh -c 'echo ${name} >> "${mark.replaceAll("\\", "/")}"; cat'`
  await git("config", "filter.made.clean", program("made"))
  await Bun.write(path.join(project, "tracked.txt"), "two\n")
  const { tool, rpc, question } = await start(provider, { home })
  const headers = { authorization: `Basic ${btoa(`vaxon:${tool.password}`)}` }
  const status = async () =>
    (await tool.api("GET", `/api/vcs/status?location%5Bdirectory%5D=${encodeURIComponent(project)}`)).data as unknown[]

  const asked = await question()
  expect(asked).toMatchObject({ programs: true, files: [".git/config"], changed: false })
  // The line is shown as git wrote it, with its quotes.
  expect(asked.starts).toEqual([expect.stringMatching(/^Runs filter\.made\.clean of \.git\/config: .*echo made/)])
  expect(await status()).toEqual([])
  expect(await text(mark)).toBe("")
  const line = await LeanTrustLine.read({ url: tool.url, headers }, project, AbortSignal.timeout(20_000))
  expect(line).toContain(".git/config")
  expect(line).toContain("vaxon trust")
  expect(line).not.toContain("\n")

  expect(await rpc("allow", { hash: asked.hash })).toEqual({ allowed: true })
  expect(await question()).toBeNull()
  expect((await status()).length).toBeGreaterThan(0)
  expect(await text(mark)).toContain("made")

  await git("config", "filter.made.smudge", program("later"))
  await git("config", "filter.made.clean", program("other"))
  await rm(mark)
  await Bun.write(path.join(project, "tracked.txt"), "three\n")
  // Before anything had the files read again, the new program is held back and the question appears.
  expect(await status()).toEqual([])
  expect(await text(mark)).toBe("")
  const again = await until<any>(question, Boolean)
  expect(again.hash).not.toBe(asked.hash)
  expect(again.starts).toHaveLength(2)
})

const AFTER =
  "After a yes git works here as usual: hooks, submodules and any other program that this repository names can run too."
const AFTER_PROGRAMS =
  "After a yes they run for the status and the diff. Hooks, submodules and fetching stay off there until this project has a yes to settings of its own."

test("both kinds of question say in the terminal what a yes allows", () => {
  const question = { hash: "one", project: "/work", files: [], starts: [], changed: false }
  expect(LeanTrustLine.list(question)).toContain(AFTER)
  expect(LeanTrustLine.list({ ...question, changed: true })).toContain(AFTER)
  expect(LeanTrustLine.list({ ...question, programs: true })).toContain(AFTER_PROGRAMS)
  expect(LeanTrustLine.list({ ...question, programs: true })).not.toContain(AFTER)
  expect(LeanTrustLine.list({ ...question, hash: LeanTrust.UNCHECKED })).not.toContain(AFTER)
})

test("the list in a terminal offers no yes to programs that could not all be read", () => {
  const starts = [LeanTrust.UNREAD]
  const question = { hash: LeanTrust.UNCHECKED, project: "/work", files: [], starts, changed: false, programs: true }
  const shown = LeanTrustLine.list(question)
  expect(shown).toContain("The programs of this repository cannot be allowed")
  expect(shown).toContain(LeanTrust.UNREAD)
  expect(shown).not.toContain("Trust the programs")
  expect(shown).not.toContain("yes")
})

test("`vaxon trust` prints a long command whole", async () => {
  const provider = fake()
  const command = `run ${"x".repeat(490)} lastword-zebra`
  const { tool } = await start(provider, {
    files: { "vaxon.jsonc": JSON.stringify({ lean: { checks: { quick: [command, "short one"] } } }) },
  })
  const shown = await tool.run(["trust", "--server", tool.url])
  expect(shown.text).toContain(`  Runs the check ${command}\n`)
  expect(shown.text).toContain("  Runs the check short one\n")
})

test("programs that could not all be read get that reason without a screen, not the advice to trust them", () => {
  const line = LeanTrust.notice({ hash: LeanTrust.UNCHECKED, project: "/work", changed: false, programs: true })
  expect(line).toContain(LeanTrust.UNREAD)
  expect(line).not.toContain("too many files")
  expect(line).not.toContain("vaxon trust")
  expect(line).not.toContain("\n")
})

test("a project with too many files gets the reason without a screen, not the advice to trust it", () => {
  const line = LeanTrust.notice({ hash: LeanTrust.UNCHECKED, project: "/work", changed: false })
  expect(line).toContain("This project has too many files to check, so its settings cannot be allowed.")
  expect(line).not.toContain("vaxon trust")
  expect(line).not.toContain("\n")
})
