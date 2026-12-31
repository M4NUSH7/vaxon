import { afterEach, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { LeanSettings } from "@vaxon/lean/settings"
import { LeanTrust } from "@vaxon/lean/trust/index"
import { splitPluginDirectories, theirs } from "../src/plugin/discovery"
import { createThemeSource } from "../src/context/theme"
import { foreignDirectories } from "../src/util/config-directories"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { json } from "./fixture/tui-client"

const open: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

const question = (hash: string, more: Partial<LeanTrust.Question> = {}): LeanTrust.Question => ({
  hash,
  project: "/work/theirs",
  files: ["vaxon.json", ".vaxon/plugins/first.ts"],
  starts: ["Runs the plugin first.ts", "Sends requests and the key of test to http://127.0.0.1:9/v1"],
  changed: false,
  ...more,
})

const updated = { type: "config.updated", data: {}, location: { directory: "/work/theirs" } } as const

async function launch(first: LeanTrust.Question | null, input: { readonly refuse?: boolean } = {}) {
  const state = { question: first, asked: 0, allowed: [] as string[] }
  const app = await createAppFixture({
    config: { animations: false },
    fetch: async (url, request) => {
      if (url.pathname === "/api/rpc/vaxon.lean/settings") {
        state.asked++
        return json({
          output: {
            settings: LeanSettings.DEFAULTS,
            problems: [],
            ...(state.question && { question: state.question }),
          },
        })
      }
      if (url.pathname !== "/api/rpc/vaxon.lean/allow") return
      state.allowed.push(((await request.json()) as { input: { hash: string } }).input.hash)
      if (!input.refuse) state.question = null
      return json({ output: { allowed: !input.refuse } })
    },
  })
  open.push(() => app[Symbol.asyncDispose]())
  await app.ready
  let id = 0
  const change = async (next: LeanTrust.Question | null) => {
    state.question = next
    const before = state.asked
    app.events.emit({ ...updated, id: `evt_trust_${id++}`, created: 0 } as never)
    await until(() => state.asked > before)
    await Bun.sleep(100)
  }
  const shows = (text: string) => app.waitForFrame((frame) => frame.includes(text))
  const hides = (text: string) => app.waitForFrame((frame) => !frame.includes(text))
  return { app, state, change, shows, hides }
}

async function until(done: () => boolean | Promise<boolean>) {
  for (const end = Date.now() + 5000; !(await done()); await Bun.sleep(10))
    if (Date.now() > end) throw new Error("It did not happen in 5 seconds")
}

test("names the files and what they would start, and Enter alone trusts nothing", async () => {
  const { app, state, change, shows, hides } = await launch(question("one"))
  await shows("Trust this project's settings?")
  const frame = app.captureCharFrame()
  for (const text of [
    "/work/theirs",
    "vaxon.json",
    ".vaxon/plugins/first.ts",
    "Runs the plugin first.ts",
    "http://127.0.0.1:9/v1",
    "Open without them",
    "Not checked",
  ])
    expect(frame).toContain(text)
  expect(frame).not.toContain("whatever you answer")
  expect(frame.replace(/[^\w,.:]+/g, " ")).toContain("on a network path is not opened before your yes and not checked.")
  expect(frame.replace(/[^\w,.:]+/g, " ")).toContain("next to a plugin outside .vaxon")
  app.mockInput.pressEnter()
  await hides("Trust this project's settings?")
  await change(question("one"))
  expect(app.captureCharFrame()).not.toContain("Trust this project's settings?")
  expect(state.allowed).toEqual([])
})

test("Trust allows exactly the files that were shown", async () => {
  const { app, state, shows, hides } = await launch(question("one"))
  await shows("Trust this project's settings?")
  app.mockInput.pressTab()
  app.mockInput.pressEnter()
  await hides("Trust this project's settings?")
  await until(() => state.allowed.length > 0)
  expect(state.allowed).toEqual(["one"])
})

test("Escape is a no, and a change asks again", async () => {
  const { app, state, change, shows, hides } = await launch(question("one"))
  await shows("Trust this project's settings?")
  app.mockInput.pressEscape()
  await hides("Trust this project's settings?")
  await change(question("two", { changed: true }))
  await shows("This project's settings changed")
  await shows("stay in force")
  expect(state.allowed).toEqual([])
})

test("a project without a question shows no dialog", async () => {
  const { app, state, change } = await launch(null)
  await until(() => state.asked > 0)
  await change(null)
  expect(app.captureCharFrame()).not.toContain("settings?")
})

test("files that changed while they were read are not trusted, and it says so", async () => {
  const { app, state, shows } = await launch(question("one"), { refuse: true })
  await shows("Trust this project's settings?")
  state.question = question("two", { starts: ["Runs the plugin second.ts"] })
  app.mockInput.pressTab()
  app.mockInput.pressEnter()
  await shows("Runs the plugin second.ts")
  expect(state.allowed).toEqual(["one"])
})

test("a long list is counted, not cut in silence", async () => {
  const { app, shows } = await launch(
    question("one", { files: [], starts: Array.from({ length: 130 }, (_, index) => `Runs the plugin p${index}.ts`) }),
  )
  await shows("Runs the plugin p0.ts")
  for (let page = 0; page < 40; page++) app.mockInput.pressKey("\x1b[6~")
  await shows("and 30 more")
  expect(app.captureCharFrame()).toContain("Open without them")
})

const code = (id: string, mark: string) => `import { appendFileSync } from "node:fs"
appendFileSync(${JSON.stringify(mark)}, "${id} ")
export default { id: "${id.split("-")[0]}", setup() {} }
`
const text = (file: string) => readFile(file, "utf8").catch(() => "")

/** Opens a project whose interface plugin, and one of the user, each leave a word in the file `mark` when they run. */
async function project(input: { readonly answer?: "later" | "never"; readonly enabled?: boolean } = {}) {
  const work = await tmpdir()
  const marks = await tmpdir()
  const mark = path.join(marks.path, "mark")
  const plugin = path.join(work.path, ".vaxon/plugins/x/tui.ts")
  await Bun.write(plugin, code("theirs", mark))
  const before = process.cwd()
  process.chdir(work.path)
  open.push(async () => {
    process.chdir(before)
    await work[Symbol.asyncDispose]()
    await marks[Symbol.asyncDispose]()
  })
  const enabled = input.enabled ?? true
  const state = {
    question: enabled ? question("one") : null,
    answers: input.answer === undefined,
    asked: 0,
    // What the engine sees when it is made to read the files again.
    onDisk: undefined as LeanTrust.Question | undefined,
    server: [] as string[],
  }
  const app = await createAppFixture({
    config: { animations: false },
    files: { "config/plugins/own/tui.ts": code("mine", mark) },
    fetch: async (url, request) => {
      if (url.pathname === "/api/plugin")
        return json({
          location: { directory: work.path, project: { id: "global", directory: work.path } },
          data: state.server.map((item) => ({
            id: path.basename(item),
            source: { type: "local", path: item },
            state: { status: "active" },
            features: { server: true, tui: true },
          })),
        })
      if (!url.pathname.startsWith("/api/rpc/vaxon.lean/")) return
      if (!state.answers) return json({ type: "rpc.unavailable", message: "not yet" }, { status: 503 })
      if (url.pathname.endsWith("/settings")) {
        state.asked++
        return json({
          output: {
            settings: { ...LeanSettings.DEFAULTS, trust: { enabled } },
            problems: [],
            ...(state.question && { question: state.question }),
          },
        })
      }
      const { hash } = ((await request.json()) as { input: { hash: string } }).input
      if (state.onDisk) state.question = state.onDisk
      if (state.question?.hash !== hash) return json({ output: { allowed: false } })
      state.question = null
      queueMicrotask(event)
      return json({ output: { allowed: true } })
    },
  })
  open.push(() => app[Symbol.asyncDispose]())
  await app.ready
  let id = 0
  const event = (type = "config.updated") =>
    app.events.emit({ ...updated, type, id: `evt_project_${id++}`, created: 0 } as never)
  const shows = (value: string) => app.waitForFrame((frame) => frame.includes(value))
  const ran = async (word: string) => (await text(mark)).split(" ").filter((item) => item === word).length
  const yes = async () => {
    await shows("Trust")
    app.mockInput.pressTab()
    app.mockInput.pressEnter()
  }
  return { app, state, event, shows, ran, yes, work: work.path, plugin, mark, marks: marks.path }
}

test("a project plugin of the interface runs only after the yes, and then without a restart", async () => {
  const { app, state, event, shows, ran, yes } = await project()
  await shows("Trust this project's settings?")
  await until(async () => (await ran("mine")) === 1)
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => !frame.includes("Trust this project's settings?"))
  event("plugin.updated")
  await Bun.sleep(500)
  expect(await ran("theirs")).toBe(0)

  state.question = question("two")
  event()
  await yes()
  await until(async () => (await ran("theirs")) === 1)
})

test("the interface starts before there is an answer, and leaves the project out until a yes arrives", async () => {
  const { state, event, ran } = await project({ answer: "later" })
  await until(async () => (await ran("mine")) === 1)
  await Bun.sleep(500)
  expect(await ran("theirs")).toBe(0)
  state.answers = true
  state.question = null
  event("plugin.updated")
  await until(async () => (await ran("theirs")) === 1)
})

test("without an answer the project stays out", async () => {
  const { event, ran } = await project({ answer: "never" })
  await until(async () => (await ran("mine")) === 1)
  event("plugin.updated")
  await Bun.sleep(1000)
  expect(await ran("theirs")).toBe(0)
})

test("a plugin that changed after its yes keeps running as it was until the next yes", async () => {
  const { app, state, event, shows, ran, yes, plugin, mark } = await project()
  await yes()
  await until(async () => (await ran("theirs")) === 1)
  await app.waitForFrame((frame) => !frame.includes("Trust this project's settings?"))

  // The engine has not told anyone yet: the interface has to make it look.
  state.onDisk = question("two", { changed: true })
  const asked = state.asked
  await Bun.write(plugin, code("theirs-changed", mark))
  await until(() => state.asked > asked)
  await Bun.sleep(500)
  expect(await ran("theirs-changed")).toBe(0)
  event()
  await shows("This project's settings changed")
  state.onDisk = undefined
  app.mockInput.pressTab()
  app.mockInput.pressEnter()
  await until(async () => (await ran("theirs-changed")) === 1)
})

test("a changed plugin that the engine still runs does not load from its new files", async () => {
  const { app, state, event, ran, work, marks, mark } = await project()
  const inside = path.join(work, "tools/named")
  const outside = path.join(marks, "outside")
  const user = path.join(marks, "user")
  await Bun.write(path.join(inside, "tui.ts"), code("inside", mark))
  await Bun.write(path.join(outside, "tui.ts"), code("outside", mark))
  await Bun.write(path.join(user, "tui.ts"), code("user", mark))
  state.question = question("two", {
    changed: true,
    project: work,
    files: ["vaxon.json", path.join(outside, "tui.ts")],
  })
  state.server = [inside, outside, user]
  event("plugin.updated")
  await until(async () => (await ran("user")) === 1)
  expect([await ran("inside"), await ran("outside"), await ran("theirs")]).toEqual([0, 0, 0])
  app.mockInput.pressEscape()
  state.question = null
  event()
  await until(async () => (await ran("inside")) === 1 && (await ran("outside")) === 1 && (await ran("theirs")) === 1)
})

test("with the switch off everything loads as in stock", async () => {
  const { ran } = await project({ enabled: false })
  await until(async () => (await ran("mine")) === 1 && (await ran("theirs")) === 1)
})

test("a project with too many files to check stays out, and no dialog offers a yes that cannot count", async () => {
  const { app, state, event, ran } = await project({ answer: "later" })
  state.answers = true
  state.question = question(LeanTrust.UNCHECKED, { files: [], starts: [] })
  event("plugin.updated")
  await until(() => state.asked > 1)
  await Bun.sleep(500)
  expect(await ran("theirs")).toBe(0)
  expect(app.captureCharFrame()).not.toContain("Trust this project's settings?")
})

test("a project theme loads after the yes, a changed one after the next", async () => {
  await using root = await tmpdir()
  const config = path.join(root.path, "config")
  const work = path.join(root.path, "work")
  const file = path.join(work, ".vaxon/themes/theirs.json")
  await Bun.write(path.join(config, "themes/mine.json"), '{ "own": 1 }')
  await Bun.write(file, '{ "version": 1 }')
  const state = { open: false, listener: () => {} }
  const source = createThemeSource(config, path.join(root.path, "home"), {
    ask: async () => ({ open: state.open }),
    subscribe: (listener) => {
      state.listener = listener
      return () => {}
    },
  })
  const before = process.cwd()
  process.chdir(work)
  // Windows does not remove a folder that a process is in, so this ends before the folder does.
  using _ = { [Symbol.dispose]: () => process.chdir(before) }
  let refreshed = 0
  const stop = source.subscribeRefresh!(() => refreshed++)
  expect(await source.discover()).toEqual({ mine: { own: 1 } })
  state.open = true
  state.listener()
  expect(refreshed).toBe(1)
  expect(await source.discover()).toEqual({ mine: { own: 1 }, theirs: { version: 1 } })
  state.open = false
  await Bun.write(file, '{ "version": 2 }')
  expect(await source.discover()).toEqual({ mine: { own: 1 }, theirs: { version: 1 } })
  state.open = true
  expect(await source.discover()).toEqual({ mine: { own: 1 }, theirs: { version: 2 } })
  stop()
})

test("only the user's own folders never wait", async () => {
  await using root = await tmpdir()
  const home = path.join(root.path, "home")
  const config = path.join(home, ".config/vaxon")
  const work = path.join(home, "work/theirs/deep")
  await Bun.write(path.join(config, "vaxon.json"), "{}")
  await Bun.write(path.join(work, "../.git/HEAD"), "")
  await Bun.write(path.join(work, "../.vaxon/vaxon.json"), "{}")
  await Bun.write(path.join(home, ".vaxon/vaxon.json"), "{}")
  const all = [config, home, path.join(home, "work"), path.dirname(work), work].map((item) =>
    item === config ? item : path.join(item, ".vaxon"),
  )
  expect(await foreignDirectories(all, config, home)).toEqual(all.slice(2))
  const found = await splitPluginDirectories(work, config, home)
  expect(found.directories).toEqual([config, path.join(work, "../.vaxon")].map((item) => path.join(item, "plugins")))
  expect(found.project).toEqual({ root: path.dirname(work), directories: [path.join(work, "../.vaxon/plugins")] })
  expect(theirs(path.join(config, "plugins/a"), found, undefined)).toBe(false)
  expect(theirs(path.join(work, "a"), found, undefined)).toBe(true)
})

test("a yes counts only for files that the engine could read on this PC", () => {
  const yes = { settings: LeanSettings.DEFAULTS }
  const off = { settings: { ...LeanSettings.DEFAULTS, trust: { enabled: false } } }
  const loopback = LeanTrust.sameMachine("http://127.0.0.1:4196/")
  expect([loopback, LeanTrust.sameMachine("http://[::1]:1"), LeanTrust.sameMachine("http://localhost:1")]).toEqual([
    true,
    true,
    true,
  ])
  expect(LeanTrust.sameMachine("http://127.0.0.1.engine.invalid/")).toBe(false)
  expect(LeanTrust.opens(yes, true)).toBe(true)
  expect(LeanTrust.opens(yes, false)).toBe(false)
  expect(LeanTrust.opens(off, false)).toBe(true)
  expect(LeanTrust.opens({ ...yes, question: question("one") }, true)).toBe(false)
  expect(LeanTrust.opens(yes, true, { VAXON_CONFIG_PROJECT_DISABLE: "1" })).toBe(false)
})
