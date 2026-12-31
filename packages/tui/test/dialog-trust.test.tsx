import { afterEach, expect, spyOn, test } from "bun:test"
import { readFile, rm } from "node:fs/promises"
import path from "node:path"
import { LeanSettings } from "@vaxon/lean/settings"
import { LeanTrust } from "@vaxon/lean/trust/index"
import * as Discovery from "../src/plugin/discovery"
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

async function launch(
  first: LeanTrust.Question | null,
  input: { readonly refuse?: boolean; readonly fail?: boolean; readonly width?: number; readonly height?: number } = {},
) {
  const state = { question: first, asked: 0, allowed: [] as string[] }
  const app = await createAppFixture({
    config: { animations: false },
    ...(input.width && { width: input.width }),
    ...(input.height && { height: input.height }),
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
      const directory = url.pathname === "/api/location" && url.searchParams.get("location[directory]")
      if (directory) return json({ directory, project: { id: directory, directory, canonical: directory } })
      if (url.pathname !== "/api/rpc/vaxon.lean/allow") return
      state.allowed.push(((await request.json()) as { input: { hash: string } }).input.hash)
      if (input.fail) return json({ type: "rpc.unavailable", message: "not now" }, { status: 503 })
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

type Engine = {
  /** Which fresh read for the plugins this answers; 0 for any other request. */
  readonly count: number
  readonly state: { question: LeanTrust.Question | null; server: string[] }
  readonly work: string
  readonly mark: string
  readonly marks: string
}

/** Opens a project whose interface plugin, and one of the user, each leave a word in the file `mark` when they run. */
async function project(
  input: {
    readonly answer?: "later" | "never"
    readonly enabled?: boolean
    /** The project has its yes from before the start. */
    readonly approved?: boolean
    /** Written into the project instead of the usual plugin, by path below it. */
    readonly files?: (mark: string) => Readonly<Record<string, string>>
    /** Stands between the engine and its answer to a request for the settings; `reply` is the answer as of its call. */
    readonly engine?: (at: Engine, reply: () => Response) => Promise<Response>
  } = {},
) {
  const work = await tmpdir()
  const marks = await tmpdir()
  const mark = path.join(marks.path, "mark")
  const plugin = path.join(work.path, ".vaxon/plugins/x/tui.ts")
  await Bun.write(plugin, code("theirs", mark))
  for (const [file, text] of Object.entries(input.files?.(mark) ?? {}))
    await Bun.write(path.join(work.path, file), text)
  const before = process.cwd()
  process.chdir(work.path)
  open.push(async () => {
    process.chdir(before)
    await work[Symbol.asyncDispose]()
    await marks[Symbol.asyncDispose]()
  })
  const enabled = input.enabled ?? true
  const state = {
    question: enabled && !input.approved ? question("one") : null,
    answers: input.answer === undefined,
    asked: 0,
    // The requests of the part that loads plugins: it has the files read again before it asks.
    fresh: 0,
    rereading: false,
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
        const count = state.rereading ? ++state.fresh : 0
        state.rereading = false
        const reply = () =>
          json({
            output: {
              settings: { ...LeanSettings.DEFAULTS, trust: { enabled } },
              problems: [],
              ...(state.question && { question: state.question }),
            },
          })
        return input.engine ? input.engine({ count, state, work: work.path, mark, marks: marks.path }, reply) : reply()
      }
      const { hash } = ((await request.json()) as { input: { hash: string } }).input
      if (hash === "") state.rereading = true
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

const ENTRY = ".vaxon/plugins/x/tui.ts"
const HELPER = ".vaxon/plugins/x/helper.ts"
const takesAlong = (mark: string) => ({
  [ENTRY]: `import "./helper"\nexport default { id: "theirs", setup() {} }\n`,
  [HELPER]: code("theirs", mark),
})

/**
 * The engine says yes to the files as it read them, and a file changes before that answer arrives. The test sets `at` to
 * the fresh read for which this happens, once the interface is quiet: from then on only the part for plugins asks.
 */
function changesAfterTheAnswer(file: (work: string) => string, delay = 0) {
  const armed = { at: 0 }
  const engine = async (engine: Engine, reply: () => Response) => {
    const response = reply()
    if (engine.count === 0 || engine.count !== armed.at) return response
    await Bun.write(file(engine.work), code("theirs-changed", engine.mark))
    // As the engine does, the question names a file outside of the project.
    engine.state.question = question("two", { changed: true, project: engine.work, files: [file(engine.work)] })
    await Bun.sleep(delay)
    return response
  }
  return { armed, engine }
}

for (const [name, read, file, files] of [
  ["its own file, after the first answer", 1, ENTRY, undefined],
  ["its own file, after the answer for the content that was taken", 2, ENTRY, undefined],
  ["a file it takes along, after the first answer", 1, HELPER, takesAlong],
  ["a file it takes along, after the answer for the content that was taken", 2, HELPER, takesAlong],
] as const)
  test(`a plugin that changes after the answer and before its import does not run: ${name}`, async () => {
    const changes = changesAfterTheAnswer((work) => path.join(work, file))
    const { state, event, shows, ran, yes, work, mark } = await project({
      approved: true,
      files,
      engine: changes.engine,
    })
    await until(async () => (await ran("theirs")) === 1)
    await Bun.sleep(500)

    changes.armed.at = state.fresh + read
    await Bun.write(path.join(work, file), code("theirs-approved", mark))
    await until(() => state.fresh >= changes.armed.at)
    await Bun.sleep(500)
    expect(await ran("theirs-changed")).toBe(0)

    event()
    await shows("This project's settings changed")
    await yes()
    await until(async () => (await ran("theirs-changed")) === 1)
  })

test("an answer that comes late does not count for files that changed after the engine read them", async () => {
  const changes = changesAfterTheAnswer((work) => path.join(work, ENTRY), 2500)
  const { ran, state, work, mark } = await project({ approved: true, engine: changes.engine })
  await until(async () => (await ran("theirs")) === 1)
  await Bun.sleep(500)

  changes.armed.at = state.fresh + 1
  await Bun.write(path.join(work, ENTRY), code("theirs-approved", mark))
  await until(() => state.fresh > changes.armed.at)
  await Bun.sleep(1000)
  expect(await ran("theirs-changed")).toBe(0)
})

test("a plugin outside the project folder does not load from files changed after the answer", async () => {
  await using outside = await tmpdir()
  const file = path.join(outside.path, "tui.ts")
  const changes = changesAfterTheAnswer(() => file)
  const { ran, state, event, mark } = await project({ approved: true, engine: changes.engine })
  await Bun.write(file, code("outside", mark))
  state.server = [outside.path]
  event("plugin.updated")
  await until(async () => (await ran("outside")) === 1)
  await Bun.sleep(500)

  changes.armed.at = state.fresh + 1
  await Bun.write(file, code("outside-approved", mark))
  await until(() => state.fresh >= changes.armed.at)
  await Bun.sleep(500)
  expect(await ran("theirs-changed")).toBe(0)
})

for (const [name, back] of [
  ["the check before the last one ahead of its import", 1],
  ["the last check ahead of its import", 0],
  ["the check that follows its import", undefined],
] as const)
  test(`a plugin that changes right after a check does not run: ${name}`, async () => {
    const { state, event, shows, ran, yes, work, mark } = await project({ approved: true })
    await until(async () => (await ran("theirs")) === 1)
    await Bun.sleep(500)

    const file = path.join(work, ENTRY)
    const real = Discovery.contentOf
    let looks = 0
    let ended = async () => {}
    const look = spyOn(Discovery, "contentOf").mockImplementation(async (...input) => {
      const content = await real(...input)
      looks++
      await ended()
      return content
    })
    open.push(async () => look.mockRestore())

    // One change with nothing in its way says how many looks at the files come before an import.
    let before = 0
    ended = async () => {
      if ((await ran("theirs-first")) === 0) before = looks
    }
    await Bun.write(file, code("theirs-first", mark))
    await until(async () => (await ran("theirs-first")) === 1)
    await Bun.sleep(500)
    expect(before).toBeGreaterThan(1)

    looks = 0
    let changed = false
    ended = async () => {
      if (changed || (back === undefined ? (await ran("theirs-approved")) === 0 : looks !== before - back)) return
      changed = true
      state.question = question("two", { changed: true, project: work, files: [file] })
      await Bun.write(file, code("theirs-changed", mark))
    }
    await Bun.write(file, code("theirs-approved", mark))
    await until(() => changed)
    await Bun.sleep(500)
    expect(await ran("theirs-changed")).toBe(0)
    expect(await ran("theirs-approved")).toBe(back === undefined ? 1 : 0)

    event()
    await shows("This project's settings changed")
    await yes()
    await until(async () => (await ran("theirs-changed")) === 1)
  })

/** At import the module changes a file of its own folder, so that its yes is for something else when it starts. */
const changesAtImport = (mark: string) => ({
  [ENTRY]: `import { appendFileSync, existsSync, writeFileSync } from "node:fs"
appendFileSync(${JSON.stringify(mark)}, "imported ")
if (!existsSync(${JSON.stringify(mark + ".once")})) {
  writeFileSync(new URL("./other.ts", import.meta.url), "// new")
  writeFileSync(${JSON.stringify(mark + ".once")}, "")
}
export default { id: "theirs", setup() { appendFileSync(${JSON.stringify(mark)}, "started ") } }
`,
})
const noticesTheChange = async (engine: Engine, reply: () => Response) => {
  if (await Bun.file(path.join(engine.work, ".vaxon/plugins/x/other.ts")).exists())
    engine.state.question = question("two", { changed: true })
  return reply()
}

test("a plugin whose files changed while it was imported is not started", async () => {
  const { state, event, shows, ran, work } = await project({
    approved: true,
    files: changesAtImport,
    engine: noticesTheChange,
  })
  await until(async () => (await ran("mine")) === 1)
  await shows("This project's settings changed")
  await Bun.sleep(500)
  expect(await ran("started")).toBe(0)

  // The files are those of the yes again: what was imported from the others is not kept.
  await rm(path.join(work, ".vaxon/plugins/x/other.ts"))
  state.question = null
  event()
  await until(async () => (await ran("started")) === 1)
  expect(await ran("imported")).toBe(2)
})

test("with the switch off a plugin that changes its folder while it is imported starts as in stock", async () => {
  const { ran } = await project({ enabled: false, files: changesAtImport })
  await until(async () => (await ran("started")) === 1)
})

test("a file that keeps changing ends neither in a hang nor in a run, until it is quiet", async () => {
  const last = 20
  const { ran, state, mark } = await project({
    approved: true,
    engine: async (engine, reply) => {
      const response = reply()
      if (engine.count > 0 && engine.count <= last)
        await Bun.write(path.join(engine.work, ENTRY), code(`theirs-${engine.count}`, engine.mark))
      return response
    },
  })
  await until(async () => (await ran("mine")) === 1)
  await until(async () => (await ran(`theirs-${last}`)) === 1)
  expect((await text(mark)).split(" ").filter((word) => word.startsWith("theirs"))).toEqual([`theirs-${last}`])
  await Bun.sleep(500)
  const asked = state.fresh
  await Bun.sleep(500)
  expect(state.fresh).toBe(asked)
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

test("a project with too many files to check says why, and offers no yes", async () => {
  const { app, state, shows, hides } = await launch(question(LeanTrust.UNCHECKED, { files: [], starts: [] }))
  await shows("cannot be allowed")
  const frame = app.captureCharFrame()
  expect(frame.replace(/[^\w,.]+/g, " ")).toContain("This project has too many files to check")
  expect(frame).toContain("Open without them")
  expect(frame).not.toMatch(/\bTrust\s*$/m)
  app.mockInput.pressTab()
  app.mockInput.pressEnter()
  await hides("cannot be allowed")
  expect(state.allowed).toEqual([])
})

test("programs that could not all be read say so, and offer no yes", async () => {
  const { app, shows } = await launch(
    question(LeanTrust.UNCHECKED, { programs: true, files: [".git/config"], starts: ["Runs diff.external"] }),
  )
  await shows("cannot be allowed")
  const frame = app.captureCharFrame()
  expect(squeezed(frame)).toContain(squeezed(LeanTrust.UNREAD))
  expect(squeezed(frame)).toContain("Runsdiff.external")
  expect(frame).not.toContain("too many files")
  expect(frame).not.toMatch(/\bTrust\s*$/m)
})

test("the question about the programs of a repository says what waits for the yes", async () => {
  const { app, shows } = await launch(
    question("one", {
      programs: true,
      files: [".git/config"],
      starts: ["Runs filter.lfs.clean of .git/config: git-lfs clean -- %f"],
    }),
  )
  await shows("Trust the programs of this repository?")
  const frame = app.captureCharFrame().replace(/[^\w,.:%]+/g, " ")
  expect(frame).toContain("git lfs clean")
  expect(frame).toContain("Until you say yes, these programs are not started")
  expect(frame).not.toContain("plugins and themes")
})

const PROGRAMS = "Trust the programs of this repository?"

test("a no to the programs of one repository is none for another one that names the same", async () => {
  const same = question("git-one", { programs: true, files: [".git/config"], starts: ["Runs core.hookspath"] })
  const { app, change, shows, hides } = await launch(same)
  await shows(PROGRAMS)
  app.mockInput.pressEnter()
  await hides(PROGRAMS)
  await change(same)
  expect(app.captureCharFrame()).not.toContain(PROGRAMS)
  await app.mockInput.typeText("/cd /work/second")
  await shows("/cd /work/second")
  app.mockInput.pressEscape()
  app.mockInput.pressEnter()
  await shows(PROGRAMS)
})

test("a yes to programs that did not arrive is asked for again", async () => {
  const same = question("git-one", { programs: true, files: [".git/config"], starts: ["Runs core.hookspath"] })
  const { app, state, change, shows, hides } = await launch(same, { fail: true })
  await shows(PROGRAMS)
  app.mockInput.pressTab()
  app.mockInput.pressEnter()
  await hides(PROGRAMS)
  await until(() => state.allowed.length > 0)
  await Bun.sleep(300)
  await change(same)
  await shows(PROGRAMS)
})

const squeezed = (frame: string) => frame.replace(/[^\w.,:()`]+/g, "")
const AFTER = squeezed(
  "After a yes git works here as usual: hooks, submodules and any other program that this repository names can run too.",
)
const AFTER_PROGRAMS = squeezed(
  "After a yes they run for the status and the diff. Hooks, submodules and fetching stay off there until this project has a yes to settings of its own.",
)

for (const programs of [false, true])
  test(`the dialog says what a yes allows, for ${programs ? "programs" : "settings"}`, async () => {
    const { app, shows } = await launch(question("one", programs ? { programs } : {}))
    await shows("Open without them")
    const frame = squeezed(app.captureCharFrame())
    expect(frame).toContain(programs ? AFTER_PROGRAMS : AFTER)
    expect(frame).not.toContain(programs ? AFTER : AFTER_PROGRAMS)
  })

for (const changed of [false, true])
  test(`a small screen shows both buttons and what a yes allows, ${changed ? "for changed settings" : "at the first question"}`, async () => {
    const starts = Array.from({ length: 20 }, (_, index) => `Runs the plugin p${index}.ts`)
    const { app, shows } = await launch(question("one", { starts, changed }), { width: 80, height: 24 })
    await shows("Open without them")
    const frame = app.captureCharFrame()
    expect(squeezed(frame)).toContain(AFTER)
    const buttons = frame.split("\n").find((line) => line.includes("Open without them"))
    expect(buttons?.replace("Open without them", "")).toMatch(/\bTrust\b/)
  })

test("the dialog cuts a long line, says how long it is and where to read it", async () => {
  const long = `Runs the check ${"y ".repeat(240)}lastword-zebra`
  const short = `Runs the check ${"z".repeat(100)}`
  const { app, shows } = await launch(question("one", { files: [], starts: [long, short] }))
  await shows("Open without them")
  const frame = squeezed(app.captureCharFrame())
  expect(frame).toContain(squeezed(`...(${long.length} characters, run \`vaxon trust\` to read all)`))
  expect(frame).not.toContain("lastwordzebra")
  expect(frame).toContain(`${squeezed(short)}`)
  expect(frame).not.toContain(squeezed(`${short}...`))
})
