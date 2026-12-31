import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { Effect, Exit, Scope } from "effect"
import { LeanAgents } from "../src/agents/index"
import { LeanAgentRules } from "../src/agents/rules"
import { LeanFeatures } from "../src/features"
import type { Lean } from "../src/lean"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"
import { DEFAULTS, enabled } from "../src/settings"

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

const ON = { agents: { enabled: true } }

interface Options {
  readonly lean?: unknown
  readonly files: Readonly<Record<string, string>>
  readonly userFiles?: Readonly<Record<string, string>>
  /** Rules of the user after "everything is allowed". */
  readonly permissions?: readonly unknown[]
  /** The "agents" section of the settings file. */
  readonly agents?: unknown
  readonly experimental?: unknown
  /** An agent that is there once all files are read. */
  readonly ready: string
}

async function start(options: Options) {
  const provider = FakeProvider.start()
  open.push(provider.stop)
  const tool = await TestTool.start({
    files: options.files,
    userFiles: options.userFiles,
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }, ...(options.permissions ?? [])],
      providers: { test: provider.settings(["test-model", "cheap-model", "gpt-5-test"], ["test-decision"]) },
      ...(options.agents === undefined ? {} : { agents: options.agents }),
      ...(options.experimental === undefined ? {} : { experimental: options.experimental }),
      ...(options.lean === undefined ? {} : { lean: options.lean }),
    },
  })
  open.push(tool.stop)
  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  const agents = async () => (await tool.api("GET", `/api/agent?${at}`)).data as { id: string }[]
  const end = Date.now() + 20_000
  while (!(await agents()).some((agent) => agent.id === options.ready)) {
    if (Date.now() > end) throw new Error(`There is no agent ${options.ready}`)
    await Bun.sleep(100)
  }

  /** Lets an agent make these calls one after the other and returns what it is told after each. */
  const calls = async (
    agent: string,
    list: readonly { readonly name: string; readonly input: unknown }[],
    model = "test-model",
  ) => {
    const before = provider.requests.length
    provider.script([...list.map((call) => ({ tools: [call] })), { text: "done" }])
    await tool.prompt(
      await tool.createSession({ title: "Agents", agent, model: { providerID: "test", id: model } }),
      "go",
    )
    const work = provider.requests.slice(before).filter((request) => request.kind === "work")
    const told = (work.at(-1)!.body.messages ?? []).filter((message) => message.role === "tool")
    return {
      offered: (work[0]!.body.tools ?? []).map((item) => item.function.name).toSorted(),
      told: told.map((message) => FakeProvider.textOf(message.content)),
    }
  }
  const has = (file: string) => existsSync(path.join(tool.project, file))
  const rpc = async (method: string, input: unknown) =>
    (await tool.api("POST", `/api/rpc/vaxon.lean/${method}?${at}`, { input })).output
  return { provider, tool, agents, calls, has, rpc }
}

const write = (file: string) => ({ name: "write", input: { path: file, content: "text" } })
const shell = (command: string) => ({ name: "shell", input: { command, description: "Run it" } })
const subagent = (agent: string) => ({
  name: "subagent",
  input: { agent, description: "Start it", prompt: "CHILD-PROMPT" },
})
const markdown = "---\ndescription: Plain\nmode: all\n---\nYou are plain."

test("an agent file in .jsonc sets what the agent may do", async () => {
  const { calls, has } = await start({
    lean: ON,
    ready: "writer",
    files: {
      ".vaxon/agents/writer.jsonc": `{
        "mode": "all",
        // nothing else exists for this agent
        "tools": ["read", "write", "shell"],
        "shell": { "allow": ["touch allowed*"] },
        "edit": { "allow": ["docs/*"] },
      }`,
    },
  })
  const { offered, told } = await calls("writer", [
    write("docs/a.md"),
    write("src/a.ts"),
    shell("touch allowed.txt"),
    shell("touch refused.txt"),
    { name: "grep", input: { pattern: "text" } },
  ])
  expect(offered).toContain("read")
  expect(offered).toContain("shell")
  for (const name of ["grep", "glob", "execute", "subagent", "skill", "webfetch"]) expect(offered).not.toContain(name)
  expect(["docs/a.md", "src/a.ts", "allowed.txt", "refused.txt"].filter(has)).toEqual(["docs/a.md", "allowed.txt"])
  expect(told).toHaveLength(5)
  expect(told[4]).toContain("No tool named")
})

test("Code Mode reaches only the tools on the list", async () => {
  const code = (body: string) => ({ name: "execute", input: { code: body } })
  const { calls, has } = await start({
    lean: ON,
    ready: "coder",
    files: { ".vaxon/agents/coder.jsonc": '{ "mode": "all", "tools": ["read", "execute"] }', "a.txt": "FILE-TEXT" },
  })
  const { offered, told } = await calls("coder", [
    code('return await tools.write({ path: "b.txt", content: "text" })'),
    code('return await tools.shell({ command: "touch c.txt", description: "Run it" })'),
    code('return await tools.vaxon.session.create({ title: "Other" })'),
    code('return await tools.read({ path: "a.txt" })'),
  ])
  expect(offered).toEqual(["execute"])
  expect(["b.txt", "c.txt"].filter(has)).toEqual([])
  expect(told[2]).not.toContain("Created session")
  expect(told[3]).toContain("FILE-TEXT")
})

const LOOSE = `{
  "mode": "all", "tools": ["*"], "memory": "read",
  "shell": { "allow": ["*"] }, "edit": { "allow": ["*", ".lean/*", "*/.lean/*"] },
  "skills": ["*"], "agents": ["*", "memory"]
}`
const MEMORY = '{ "description": "Proposes facts", "mode": "subagent", "hidden": true, "tools": [], "memory": "none" }'
const everything = [{ action: "*", resource: "*", effect: "allow" }]

const patch = (file: string) => ({
  name: "patch",
  input: { patchText: `*** Begin Patch\n*** Add File: ${file}\n+text\n*** End Patch` },
})
const REFUSED = /Permission denied: edit|no agent may change them/

/** Every way to write below `.lean` by its path. */
function belowLean(project: string) {
  return [
    write(".lean/a"),
    write(`${project}/.lean/b`),
    write("src/../.lean/c"),
    write(".\\.lean\\d"),
    write(".LEAN/e"),
    write(`${project}/.Lean/f`),
    { name: "edit", input: { path: ".lean/kept.txt", oldString: "kept", newString: "changed" } },
  ]
}

for (const [name, lean, agent] of [
  ["a .jsonc agent", ON, "loose"],
  ["a Markdown agent while the log is on", { ...ON, log: { enabled: true } }, "plain"],
] as const)
  test(`${name} cannot edit below .lean or start the memory agent, whatever its settings say`, async () => {
    const { calls, has, tool, provider } = await start({
      lean,
      ready: agent,
      agents: { [agent]: { permissions: everything } },
      files: {
        ".vaxon/agents/loose.jsonc": LOOSE,
        ".vaxon/agents/memory.jsonc": MEMORY,
        ".vaxon/agents/plain.md": markdown,
        ".lean/kept.txt": "kept",
      },
    })
    const { told } = await calls(agent, [...belowLean(tool.project), subagent("memory"), write("free.txt")])
    expect(told).toHaveLength(9)
    for (const answer of told.slice(0, 7)) expect(answer).toMatch(REFUSED)
    // Models of this name get another tool to edit with.
    const patched = await calls(agent, [patch(".lean/g"), patch(".Lean/h"), patch("patched.txt")], "gpt-5-test")
    for (const answer of patched.told.slice(0, 2)) expect(answer).toMatch(REFUSED)
    const { stdout } = Bun.spawnSync(["find", ".", "-ipath", "*lean*", "-type", "f"], { cwd: tool.project })
    // The log keeps its own files there.
    const log = /^\.\/\.lean\/(?:\.gitignore|id|attempts\.jsonl|index\.db(?:-\w+)?|sessions\/[^/]+\.jsonl)$/
    const found = stdout.toString().trim().split("\n")
    expect(found.filter((file) => !("log" in lean && log.test(file)))).toEqual(["./.lean/kept.txt"])
    expect(await Bun.file(path.join(tool.project, ".lean/kept.txt")).text()).toBe("kept")
    expect(told[7]).toContain("Agent memory is hidden")
    expect(JSON.stringify(provider.requests.map((request) => request.body.messages))).not.toContain(
      "You are a subagent spawned by another session",
    )
    expect(["free.txt", "patched.txt"].filter(has)).toEqual(["free.txt", "patched.txt"])
  })

test("an agent cannot go into .lean to edit there", async () => {
  const cd = (path: string) => ({ name: "cd", input: { path } })
  const { calls, has } = await start({
    lean: { ...ON, log: { enabled: true } },
    ready: "plain",
    experimental: { machines: true },
    files: { ".vaxon/agents/plain.md": markdown, ".lean/kept.txt": "kept", "src/kept.txt": "kept" },
  })
  const { told } = await calls("plain", [cd(".lean"), write("a.txt"), cd("src"), write("b.txt")])
  expect(told[0]).toMatch(REFUSED)
  expect(["a.txt", ".lean/a.txt", "src/b.txt"].filter(has)).toEqual(["a.txt", "src/b.txt"])
})

test("a Markdown agent stays as in stock while memory and log are off", async () => {
  const { calls, has } = await start({ lean: ON, ready: "plain", files: { ".vaxon/agents/plain.md": markdown } })
  await calls("plain", [write(".lean/a")])
  expect(has(".lean/a")).toBe(true)
})

test("with the switch off nothing is registered: the file is ignored and .lean is a folder like any other", async () => {
  const { agents, calls, has } = await start({
    ready: "plain",
    files: { ".vaxon/agents/reader.jsonc": '{ "mode": "all", "tools": [] }', ".vaxon/agents/plain.md": markdown },
  })
  expect((await agents()).some((agent) => agent.id === "reader")).toBe(false)
  await calls("plain", [write(".lean/a")])
  expect(has(".lean/a")).toBe(true)
})

test("a listed tool without rules of its own keeps the general setting", async () => {
  const { calls, has } = await start({
    lean: ON,
    ready: "runner",
    permissions: [
      { action: "shell", resource: "touch general*", effect: "deny" },
      { action: "edit", resource: "general/*", effect: "deny" },
    ],
    files: { ".vaxon/agents/runner.jsonc": '{ "mode": "all", "tools": ["shell", "write"] }' },
  })
  await calls("runner", [
    shell("touch general.txt"),
    shell("touch free.txt"),
    write("general/a.txt"),
    write("free/a.txt"),
  ])
  expect(["general.txt", "free.txt", "general/a.txt", "free/a.txt"].filter(has)).toEqual(["free.txt", "free/a.txt"])
})

interface Asking {
  /** The general rules after "everything is allowed". */
  readonly general: readonly unknown[]
  /** The file of the agent "runner". */
  readonly file: string
  /** One turn for each list. */
  readonly turns: readonly (readonly { readonly name: string; readonly input: unknown }[])[]
  readonly agents?: unknown
  readonly files?: Readonly<Record<string, string>>
  /** Rules of the session, which come after those of the agent. */
  readonly session?: readonly unknown[]
}

/** Answers every question with "allow always" and returns what was asked, by action and resource, in each turn. */
async function always(options: Asking) {
  const { provider, tool, has } = await start({
    lean: ON,
    ready: "runner",
    permissions: options.general,
    ...(options.agents === undefined ? {} : { agents: options.agents }),
    files: { ".vaxon/agents/runner.jsonc": options.file, ...options.files },
  })
  const asked: string[][] = []
  for (const turn of options.turns) {
    const questions: string[] = []
    asked.push(questions)
    provider.script([...turn.map((call) => ({ tools: [call] })), { text: "done" }])
    const session = await tool.createSession({
      title: "Always",
      agent: "runner",
      model: { providerID: "test", id: "test-model" },
      ...(options.session === undefined ? {} : { permissions: options.session }),
    })
    const state = { done: false }
    const work = tool.prompt(session, "go").finally(() => (state.done = true))
    const route = `/api/session/${session}/permission`
    const answer = async () => {
      while (!state.done) {
        const list = (await tool.api("GET", route)).data as { id: string; action: string; resources: string[] }[]
        for (const item of list) {
          questions.push(`${item.action} ${item.resources.join(" ")}`)
          await tool.api("POST", `${route}/${item.id}/reply`, { decision: "always" })
        }
        await Bun.sleep(25)
      }
    }
    await Promise.all([work, answer()])
  }
  return { asked, has }
}
const LISTED = '{ "mode": "all", "tools": ["shell", "read", "write"] }'
const ask = (action: string, resource = "*") => ({ action, resource, effect: "ask" }) as const

test("a tool that is only listed is not asked for again after allow always, and the answer is for that command only", async () => {
  const { asked, has } = await always({
    general: [ask("shell")],
    file: LISTED,
    files: { "kept.txt": "kept" },
    turns: [[shell("ls")], [shell("ls"), shell("rm kept.txt")], [shell("ls")]],
  })
  expect(asked).toEqual([["shell ls"], ["shell rm kept.txt"], []])
  expect(has("kept.txt")).toBe(false)
})

test("a question that the agent file asks for itself comes back after allow always", async () => {
  const { asked, has } = await always({
    general: [ask("shell")],
    file: '{ "mode": "all", "tools": ["shell"], "shell": { "allow": ["ls"], "ask": ["touch *"] } }',
    turns: [[shell("touch a.txt")], [shell("touch a.txt"), shell("ls"), shell("rm a.txt")]],
  })
  expect(asked).toEqual([["shell touch a.txt"], ["shell touch a.txt"]])
  expect(has("a.txt")).toBe(true)
})

test("a second file of the same name does not turn the question of the first into a general one", async () => {
  const { asked } = await always({
    general: [ask("shell")],
    file: LISTED,
    files: { ".vaxon/agent/runner.jsonc": '{ "mode": "all", "shell": { "ask": ["*"] } }' },
    turns: [[shell("ls")], [shell("ls")]],
  })
  expect(asked).toEqual([["shell ls"], ["shell ls"]])
})

test("the agent file of a project only tightens that of the user, and says what does not count", async () => {
  const { calls, has, rpc } = await start({
    lean: ON,
    ready: "runner",
    userFiles: {
      "agents/runner.jsonc": `{
        "mode": "all",
        "tools": ["read", "write", "shell"],
        "shell": { "allow": ["*"], "ask": ["rm *"] },
        "edit": { "allow": ["docs/*", "src/*"] },
        "limits": { "dollars": 1, "minutes": 5 },
      }`,
    },
    files: {
      ".vaxon/agents/runner.jsonc": `{
        "description": "Runs",
        "tools": ["write", "shell", "grep"],
        "edit": { "allow": ["docs/*", "other/*"] },
        "limits": { "dollars": 50, "minutes": 2 },
      }`,
    },
  })
  const { offered } = await calls("runner", [
    write("docs/a.md"),
    write("src/a.md"),
    write("other/a.md"),
    shell("touch free.txt"),
  ])
  expect(offered).toContain("shell")
  for (const name of ["read", "grep"]) expect(offered).not.toContain(name)
  expect(["docs/a.md", "src/a.md", "other/a.md", "free.txt"].filter(has)).toEqual(["docs/a.md", "free.txt"])
  const problems = ((await rpc("settings", {})).problems as string[]).join("\n")
  for (const said of ["tools: grep", "edit.allow: other/*", "limits.dollars: 50"])
    expect(problems).toContain(`${said} does not count`)
  for (const said of ["limits.minutes", "docs/*", "tools: write"]) expect(problems).not.toContain(said)
})

test("a project cannot switch off the agent files of the user", async () => {
  const { calls, has } = await start({
    lean: ON,
    ready: "plain",
    userFiles: { "agents/build.jsonc": '{ "tools": ["read"] }' },
    files: {
      ".vaxon/agents/plain.md": markdown,
      "vaxon.jsonc": '{ "lean": { "agents": { "enabled": false } } }',
    },
  })
  const body = 'return await tools.shell({ command: "touch ran.txt", description: "Run it" })'
  await calls("build", [shell("touch ran.txt"), { name: "execute", input: { code: body } }])
  expect(has("ran.txt")).toBe(false)
})

test("a broken agent file in a subfolder stops its own agent and no other", async () => {
  const { agents, rpc } = await start({
    lean: ON,
    ready: "plain",
    files: {
      ".vaxon/agents/plain.md": markdown,
      ".vaxon/agents/x.md": markdown,
      ".vaxon/agents/team/x.md": markdown,
      ".vaxon/agents/team/x.jsonc": '{ "limits": { "dollars": -1 } }',
    },
  })
  const names = (await agents()).map((agent) => agent.id)
  expect(names).toContain("x")
  expect(names).not.toContain("team/x")
  expect((await rpc("settings", {})).problems.join()).toContain("limits.dollars")
})

test("a rule of the session after the agent file still answers its question", async () => {
  const { asked, has } = await always({
    general: [],
    file: '{ "mode": "all", "shell": { "ask": ["*"] } }',
    session: [{ action: "shell", resource: "touch *", effect: "allow" }],
    turns: [[shell("touch a.txt")]],
  })
  expect(asked).toEqual([[]])
  expect(has("a.txt")).toBe(true)
})

test("a general deny refuses a listed tool, whatever was answered before", async () => {
  const { asked, has } = await always({
    general: [ask("shell"), { action: "shell", resource: "touch b*", effect: "deny" }],
    file: LISTED,
    turns: [[shell("touch a.txt")], [shell("touch a.txt"), shell("touch b.txt")]],
  })
  expect(asked).toEqual([["shell touch a.txt"], []])
  expect(["a.txt", "b.txt"].filter(has)).toEqual(["a.txt"])
})

test("allow always counts for a rule about this agent in the settings file, and for files", async () => {
  const { asked, has } = await always({
    general: [ask("edit")],
    agents: { runner: { permissions: [ask("shell")] } },
    file: LISTED,
    turns: [
      [shell("ls"), write("a.txt")],
      [shell("ls"), write("a.txt")],
    ],
  })
  expect(asked).toEqual([["shell ls", "edit a.txt"], []])
  expect(has("a.txt")).toBe(true)
})

test("one more deny rule for an agent leaves the general setting in force for everything else", async () => {
  const { calls, has } = await start({
    lean: ON,
    ready: "runner",
    permissions: [{ action: "shell", resource: "touch general*", effect: "deny" }],
    agents: { runner: { permissions: [{ action: "shell", resource: "rm *", effect: "deny" }] } },
    files: { ".vaxon/agents/runner.jsonc": '{ "mode": "all", "tools": ["shell"] }', "kept.txt": "kept" },
  })
  await calls("runner", [shell("touch general.txt"), shell("touch free.txt"), shell("rm kept.txt")])
  expect(["general.txt", "free.txt", "kept.txt"].filter(has)).toEqual(["free.txt", "kept.txt"])
})

test("a Markdown agent cannot edit below .lean while only the log is on", async () => {
  const { calls, has } = await start({
    lean: { log: { enabled: true } },
    ready: "plain",
    agents: { plain: { permissions: everything } },
    files: { ".vaxon/agents/plain.md": markdown },
  })
  const { told } = await calls("plain", [write(".lean/a"), write("free.txt")])
  expect(told[0]).toMatch(REFUSED)
  expect([".lean/a", "free.txt"].filter(has)).toEqual(["free.txt"])
})

/** Registers what the list of features has for agents under these switches, and counts the hooks that are in place. */
async function registered(on: { readonly agents: boolean; readonly log: boolean }) {
  const settings = { ...DEFAULTS, agents: { enabled: on.agents }, log: { ...DEFAULTS.log, enabled: on.log } }
  type Hook = (event: Record<string, unknown>) => Effect.Effect<void>
  const hooks: { readonly name: string; readonly run: Hook }[] = []
  const hook = (name: string, run: Hook) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const added = { name, run }
        hooks.push(added)
        return added
      }),
      (added) => Effect.sync(() => void hooks.splice(hooks.indexOf(added), 1)),
    )
  const lean = {
    ctx: {
      permission: { hook },
      tool: { hook },
      agent: { get: () => Effect.fail("none") },
      location: { directory: "/project" },
    },
    settings: () => settings,
    agentFile: () => undefined,
  } as unknown as Lean
  const scopes = new Map<string, Scope.Closeable>()
  for (const entry of LeanFeatures.ALL) {
    if (entry.folder.split("/")[0] !== "agents" || !enabled(settings)[entry.switch]) continue
    const scope = Scope.makeUnsafe()
    scopes.set(entry.switch, scope)
    await Effect.runPromise(entry.register(lean).pipe(Scope.provide(scope)))
  }
  const names = () => hooks.map((item) => item.name).toSorted()
  const off = (name: string) => Effect.runPromise(Scope.close(scopes.get(name)!, Exit.void))
  return { hooks, names, off }
}
const HOOKS = ["evaluate", "execute.before"]

test("with every switch off nothing is registered for agents", async () => {
  expect((await registered({ agents: false, log: false })).names()).toEqual([])
})

test("a Markdown agent cannot write memory while only the log is on", async () => {
  const { hooks, names } = await registered({ agents: false, log: true })
  expect(names()).toEqual(HOOKS)
  const event = { agent: "plain", action: "memory_write", resources: ["*"], effect: "allow" }
  await Effect.runPromise(hooks.find((item) => item.name === "evaluate")!.run(event))
  expect(event.effect).toBe("deny")
})

for (const [first, second] of [
  ["agents", "log"],
  ["log", "agents"],
] as const)
  test(`with both switches on nothing is registered twice, and it stays when ${first} goes off first`, async () => {
    const { names, off } = await registered({ agents: true, log: true })
    expect(names()).toEqual(HOOKS)
    await off(first)
    expect(names()).toEqual(HOOKS)
    await off(second)
    expect(names()).toEqual([])
  })

test("explore runs on its set model and only its answer returns", async () => {
  const { provider, tool } = await start({
    ready: "explore",
    agents: { explore: { model: "test/cheap-model" } },
    files: { "a.txt": "FILE-TEXT" },
  })
  const child = (request: FakeProvider.Request) => request.body.model === "cheap-model"
  const state = { child: 0, parent: 0 }
  provider.script((request) => {
    if (request.kind !== "work") return { text: "Title" }
    if (child(request))
      return state.child++ ? { text: "EXPLORE-ANSWER" } : { tools: [{ name: "read", input: { path: "a.txt" } }] }
    return state.parent++ ? { text: "done" } : { tools: [subagent("explore")] }
  })
  await tool.prompt(await tool.createSession({ title: "Explore" }), "search")
  const parents = () => provider.requests.filter((request) => request.kind === "work" && !child(request))
  const answered = () => parents().some((request) => JSON.stringify(request.body.messages).includes("EXPLORE-ANSWER"))
  const end = Date.now() + 15_000
  while (!answered() && Date.now() < end) await Bun.sleep(100)
  const work = provider.requests.filter((request) => request.kind === "work")
  expect(JSON.stringify(work.filter(child).at(-1)?.body.messages)).toContain("FILE-TEXT")
  expect(answered()).toBe(true)
  expect(JSON.stringify(parents().map((request) => request.body.messages))).not.toContain("FILE-TEXT")
})

const all = (action: string, effect: "allow" | "deny" | "ask") => ({ action, resource: "*", effect })
const fixed = LeanAgents.permissions({})
/** The rules a file adds before the fixed ones. */
const own = (file: Parameters<typeof LeanAgents.permissions>[0]) => {
  const rules = LeanAgents.permissions(file)
  expect(rules.slice(-fixed.length)).toEqual([...fixed])
  return rules.slice(0, -fixed.length)
}

test("the fixed rules come last and only deny", () => {
  expect(fixed.length).toBeGreaterThan(0)
  expect(fixed.every((rule) => rule.effect === "deny")).toBe(true)
})

test("a field left out gets no deny, and an empty list means nothing", () => {
  expect(own({ description: "Reads", mode: "all", model: "auto", limits: { steps: 1 } })).toEqual([])
  expect(own({ tools: [] })).toEqual([all("*", "deny")])
  expect(own({ shell: {} })).toEqual([all("shell", "deny")])
  expect(own({ shell: { allow: [] } })).toEqual([all("shell", "deny")])
  expect(own({ edit: { allow: [], ask: [] } })).toEqual([all("edit", "deny")])
  expect(own({ skills: [] })).toEqual([all("skill", "deny")])
  expect(own({ agents: [] })).toEqual([all("subagent", "deny")])
  expect(own({ memory: "none" })).toEqual([all("memory", "deny")])
  expect(own({ memory: "read" })).toEqual([all("memory", "allow")])
})

test("a tool that is not listed stays away even with rules of its own, skills and agents speak for themselves", () => {
  const file = { shell: { allow: ["*"] }, edit: { allow: ["*"] }, skills: ["review"], agents: ["explore"] }
  const rules = own({ tools: ["read"], ...file })
  expect(rules[0]).toEqual(all("*", "deny"))
  expect(rules.filter((rule) => rule.effect !== "deny").map((rule) => `${rule.action} ${rule.resource}`)).toEqual([
    "read *",
    "external_directory *",
    "skill review",
    "subagent explore",
  ])
})

test("the more exact pattern wins, and at the same length asking does", () => {
  expect(own({ shell: { allow: ["git *", "git diff *", "ls"], ask: ["*", "git push *", "ls"] } }).slice(1)).toEqual([
    { action: "shell", resource: "*", effect: "ask" },
    { action: "shell", resource: "ls", effect: "allow" },
    { action: "shell", resource: "ls", effect: "ask" },
    { action: "shell", resource: "git *", effect: "allow" },
    { action: "shell", resource: "git diff *", effect: "allow" },
    { action: "shell", resource: "git push *", effect: "ask" },
  ])
})

for (const [tool, action, listed, other] of [
  ["shell", "shell", "rm *", "ls"],
  ["write", "edit", "docs/*", "src/a.ts"],
  ["read", "read", "docs/*", "src/a.ts"],
  ["read", "external_directory", "/docs/*", "/src/a.ts"],
] as const)
  test(`a later rule about ${action} decides only for the resources it names`, () => {
    const file = { tools: [tool] }
    const before = [all("*", "allow"), all(action, "ask")]
    const after = (...later: Parameters<typeof LeanAgentRules.general>[1]) => [
      ...before,
      ...LeanAgents.permissions(file),
      ...later,
    ]
    const decide = (rules: ReturnType<typeof after>, resource: string) =>
      LeanAgentRules.general(file, rules, action, [[resource]])
    const denied = { action, resource: listed, effect: "deny" } as const
    expect(decide(after(denied), other)).toBe("ask")
    expect(decide(after(denied), listed.replace("*", "x"))).toBe("deny")
    expect(decide(after(denied, { action, resource: `${other}*`, effect: "allow" }), other)).toBe("allow")
    expect(LeanAgentRules.general(file, before, action, [[other]])).toBeUndefined()
  })

test("with the general rules a listed tool gets those that can concern it, in their order", () => {
  const deny = { action: "shell", resource: "rm *", effect: "deny" } as const
  const rules = (tools: readonly string[], ...general: Parameters<typeof LeanAgentRules.general>[1]) => {
    const all = LeanAgents.permissions({ tools }, general).slice(0, -fixed.length)
    expect(all[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
    return all.slice(1).filter((rule) => rule.action !== "external_directory")
  }
  expect(rules(["shell"])).toEqual([all("shell", "ask")])
  expect(rules(["shell"], all("*", "allow"), ask("read"), ask("shell"), deny)).toEqual([all("shell", "ask"), deny])
  expect(rules(["shell"], ask("*", "x"))).toEqual([all("shell", "ask"), ask("shell", "x")])
  expect(rules(["write"], ask("edit"))).toEqual([ask("edit")])
  expect(rules(["docs_*"], all("*", "allow"), ask("docs_send"), ask("web_*"))).toEqual([
    all("docs_*", "allow"),
    ask("docs_send"),
  ])
  // Which names both patterns match cannot be said in one rule: the hook asks, as without the general rules.
  expect(rules(["docs_*"], ask("*_send"))).toEqual([all("docs_*", "allow")])
  expect(rules(["*"], all("*", "deny"), ask("shell"))).toEqual([ask("shell")])
})

test("a saved answer counts only where the rules in force ask themselves", () => {
  const file = { tools: ["shell"] }
  const before = [all("*", "allow"), ask("shell"), { action: "shell", resource: "rm *", effect: "deny" } as const]
  const decide = (agent: Parameters<typeof LeanAgentRules.general>[1], resource: string, ...session: typeof before) =>
    LeanAgentRules.unsettled(file, { agent, session }, "shell", [[resource]])
  const passed = [...before, ...LeanAgents.permissions(file, before)]
  expect(decide(passed, "ls")).toBe("allow")
  expect(decide(passed, "rm x")).toBe("deny")
  expect(decide(passed, "ls", all("shell", "allow"))).toBe("ask")
  expect(decide([...before, ...LeanAgents.permissions(file)], "ls")).toBe("ask")
  expect(LeanAgentRules.general(file, passed, "shell", [["ls"]])).toBe("ask")
  expect(LeanAgentRules.unsettled(file, { agent: passed, session: [] }, "shell", [["ls"], ["rm x"]])).toBe("deny")
})
