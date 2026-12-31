import { expect, test } from "bun:test"
import path from "node:path"
import { LeanSettings } from "@vaxon/lean/settings"
import { FakeProvider } from "@vaxon/lean/testing/provider"
import { TestTool } from "@vaxon/lean/testing/tool"
import { LeanTui } from "@vaxon/lean/tui"
import { builtins } from "../src/plugin/builtins"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { json } from "./fixture/tui-client"

type Body = Record<string, unknown>

const location = {
  directory: "/tmp/vaxon/packages/tui",
  project: { id: "project", directory: "/tmp/vaxon", canonical: "/tmp/vaxon" },
}

interface Options {
  mode?: "off" | "log" | "fixed" | "auto"
  model?: string
  /** Folder with saved preferences. */
  state?: string
  shown?: string
}

async function launch(options: Options = {}) {
  const created: Body[] = []
  const switched: unknown[] = []
  const prompts: unknown[] = []
  const picks: (string | null)[] = []
  const calls: string[] = []
  const written: unknown[] = []
  const settings = {
    ...LeanSettings.DEFAULTS,
    router: { ...LeanSettings.DEFAULTS.router, mode: options.mode ?? ("off" as const) },
  }
  const asked: string[] = []
  const setup = await createAppFixture({
    args: options.model ? { model: options.model } : {},
    config: { animations: false },
    ...(options.state ? { state: options.state } : {}),
    fetch: async (url, request) => {
      if (url.pathname === "/api/rpc/vaxon.lean/settings") {
        asked.push(url.pathname)
        return json({ output: { settings, problems: [] } })
      }
      if (url.pathname === "/api/rpc/vaxon.lean/set") {
        written.push(((await request.json()) as Body).input)
        return json({ output: { problems: [] } })
      }
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            { id: "model", providerID: "demo", name: "Demo Model", variants: [{ id: "high" }] },
            { id: "second", providerID: "demo", name: "Second Model", variants: [] },
          ],
        })
      if (url.pathname === "/api/session" && request.method === "POST") {
        const record = (await request.json()) as Body
        created.push(record)
        return json({ data: info(record) })
      }
      if (/^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
        calls.push("prompt")
        picks.push(request.headers.get("x-vaxon-picked-model"))
        prompts.push(await request.json())
        return json({ data: {} })
      }
      if (/^\/api\/session\/[^/]+\/model$/.test(url.pathname)) {
        calls.push("switch")
        switched.push(await request.json())
        return new Response(null, { status: 204 })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/agent$/.test(url.pathname)) return new Response(null, { status: 204 })
      if (/^\/api\/session\/[^/]+$/.test(url.pathname)) return json({ data: info(created[0] ?? {}) })
      return undefined
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes(options.shown ?? "Demo Model"))
  await setup.waitForFrame(() => asked.length > 0 && LeanTui.settingValue(["router", "mode"]) !== undefined)
  return { setup, created, switched, prompts, picks, calls, written }
}

function info(record: Body) {
  return {
    ...record,
    location: { directory: location.directory },
    projectID: "project",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
}

const send = async (run: Awaited<ReturnType<typeof launch>>, text: string) => {
  await run.setup.mockInput.typeText(text)
  run.setup.mockInput.pressEnter()
  const before = run.prompts.length
  await run.setup.waitForFrame(() => run.prompts.length > before)
}

test("the effort level is offered as /effort, and pairing a device is no command", async () => {
  const run = await launch()
  await using setup = run.setup
  await setup.mockInput.typeText("/effo")
  await setup.waitForFrame((frame) => frame.includes("Switch model variant"))
  expect(setup.captureCharFrame()).toContain("/effort")
  expect(setup.captureCharFrame()).not.toContain("/variants")
  for (let count = 0; count < 5; count++) setup.mockInput.pressBackspace()
  await setup.mockInput.typeText("/")
  await setup.waitForFrame((frame) => frame.includes("/agents"))
  await setup.mockInput.typeText("pair")
  await setup.waitForFrame((frame) => !frame.includes("/agents"))
  expect(setup.captureCharFrame()).not.toContain("Pair device")
  // An unsent draft would be there again in the next test.
  for (let count = 0; count < 5; count++) setup.mockInput.pressBackspace()
})

// What the interface sends does not depend on the router, nor on knowing its settings.
for (const mode of ["off", "log", "fixed", "auto"] as const) {
  test(`with the router "${mode}", a recent model that is not the server's default is sent and is no pick`, async () => {
    await using state = await tmpdir()
    await Bun.write(
      path.join(state.path, "model.json"),
      JSON.stringify({ recent: [{ providerID: "demo", modelID: "second" }] }),
    )
    const run = await launch({ mode, state: state.path, shown: "Second Model" })
    await using _ = run.setup
    await send(run, "hello")
    expect(run.created[0]).toMatchObject({ model: { providerID: "demo", id: "second" } })
    expect(run.calls).toEqual(["switch", "prompt"])
    expect(run.picks).toEqual([null])
    expect(JSON.stringify([run.created, run.switched, run.prompts])).not.toContain("pick")
  })

  test(`with the router "${mode}", a model named with --model is sent, and the message names it as a pick`, async () => {
    const run = await launch({ mode, model: "demo/second", shown: "Second Model" })
    await using _ = run.setup
    await send(run, "hello")
    expect(run.created[0]).toMatchObject({ model: { providerID: "demo", id: "second" } })
    expect(run.calls).toEqual(["switch", "prompt"])
    expect(run.picks).toEqual(["demo%2Fsecond"])
    expect(JSON.stringify([run.created, run.switched, run.prompts])).not.toContain("pick")
  })
}

for (const [name, model, store, expected] of [
  ["a pick", "test/picked", "", "picked"],
  ["a pick that is stored late", "test/picked", "delayed", "picked"],
  ["a pick that cannot be stored", "test/picked", "failing", "picked"],
  ["a default", undefined, "", "routed"],
] as const)
  test(`with the settings still unknown and a router on, ${name} sends the first request to the model "${expected}"`, async () => {
    const provider = FakeProvider.start(() => ({ text: "done" }))
    const tool = await TestTool.start({
      settings: {
        model: "test/default",
        providers: { test: provider.settings(["default", "picked", "routed"]) },
        lean: { router: { mode: "fixed" } },
      },
      env: { LEAN_TEST_STORE: store },
      preload: path.join(import.meta.dir, "../../lean/test/fixture/router.ts"),
    })
    const names: (string | null)[] = []
    const closing = Promise.withResolvers<void>()
    try {
      await using setup = await createAppFixture({
        args: model ? { model } : {},
        config: { animations: false },
        fetch: async (url, request) => {
          if (url.pathname === "/api/rpc/vaxon.lean/settings") {
            await closing.promise
            return json({}, { status: 500 })
          }
          if (url.pathname.endsWith("/prompt")) names.push(request.headers.get("x-vaxon-picked-model"))
          const target = new URL(url.pathname + url.search, tool.url)
          if (target.searchParams.has("location[directory]"))
            target.searchParams.set("location[directory]", tool.project)
          const headers = new Headers(request.headers)
          headers.set("authorization", `Basic ${btoa(`vaxon:${tool.password}`)}`)
          headers.set("accept-encoding", "identity")
          const body = request.method === "GET" ? undefined : await request.arrayBuffer()
          return fetch(target, { method: request.method, headers, body, signal: request.signal })
        },
      })
      // The fixture ends only when every request has an answer.
      using _ = { [Symbol.dispose]: closing.resolve }
      await setup.ready
      // A real server answers between two frames only when the loop is free.
      const until = async (done: () => boolean) => {
        const end = Date.now() + 20_000
        while (!done() && Date.now() < end) await Bun.sleep(25)
      }
      await until(() => setup.captureCharFrame().includes(model ? "picked" : "default"))
      expect(LeanTui.settingValue(["router", "mode"])).toBeUndefined()
      await setup.mockInput.typeText("hello")
      setup.mockInput.pressEnter()
      const work = () => provider.requests.filter((request) => request.kind === "work")
      await until(() => work().length === 1 && setup.captureCharFrame().includes("done"))
      expect(work()[0]?.body.model).toBe(expected)
      // What the router chose is the session's model now, and still no pick.
      await setup.mockInput.typeText("again")
      setup.mockInput.pressEnter()
      await until(() => work().length === 2)
      expect(work()[1]?.body.model).toBe(expected)
      const name = model ? encodeURIComponent(model) : null
      expect(names).toEqual([name, name])
    } finally {
      await tool.stop()
      await provider.stop()
    }
  })

test("commands and settings rows registered in one place are shown and write to the settings file", async () => {
  const place = builtins.findIndex((plugin) => plugin.id === "vaxon.lean")
  const ran: string[] = []
  const stock = builtins.splice(
    place,
    1,
    LeanTui.plugin(() => ({
      commands: () => [
        {
          id: "lean.example",
          title: "Example command",
          slash: { name: "example" },
          run: () => void ran.push("example"),
        },
      ],
      settings: () => [
        { title: "Example switch", description: "An example", path: ["log", "enabled"], values: [false, true] },
      ],
    })),
  )
  try {
    const run = await launch()
    await using setup = run.setup
    await setup.mockInput.typeText("/example")
    await setup.waitForFrame((frame) => frame.includes("Example command"))
    setup.mockInput.pressEnter()
    await setup.waitForFrame(() => ran.length === 1)

    await setup.mockInput.typeText("/settings")
    await setup.waitForFrame((frame) => frame.includes("Open settings") || frame.includes("/settings"))
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Appearance"))
    await setup.mockInput.typeText("Example switch")
    await setup.waitForFrame((frame) => frame.includes("false") && !frame.includes("Appearance"))
    expect(setup.captureCharFrame()).toContain("Lean")
    setup.mockInput.pressArrow("right")
    await setup.waitForFrame(() => run.written.length === 1)
    expect(run.written).toEqual([{ target: "user", path: ["log", "enabled"], value: true }])
  } finally {
    builtins.splice(place, 1, ...stock)
  }
})
