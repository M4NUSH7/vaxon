import { afterEach, expect, test } from "bun:test"
import path from "node:path"
import { LeanPick } from "../src/pick"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

const picked = { providerID: "test", id: "picked" }

/** Nothing waits for the project here, so the first message meets a cold start. */
async function start(store = "", mode = "fixed") {
  const provider = FakeProvider.start(() => ({ text: "done" }))
  open.push(provider.stop)
  const options: TestTool.Options = {
    settings: {
      model: "test/default",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: provider.settings(["default", "picked", "routed"], ["test-decision"]) },
      lean: { router: { mode } },
    },
    env: { LEAN_TEST_STORE: store },
    preload: path.join(import.meta.dir, "fixture/router.ts"),
  }
  const tool = await TestTool.start(options)
  open.push(tool.stop)
  return { provider, tool, options }
}

const work = (provider: FakeProvider.Provider) => provider.requests.filter((request) => request.kind === "work")
const models = (provider: FakeProvider.Provider) => work(provider).map((request) => request.body.model)

async function send(tool: TestTool.Tool, session: string, route: string, body: unknown, header?: string) {
  const response = await fetch(new URL(`/api/session/${session}/${route}`, tool.url), {
    method: "POST",
    headers: {
      authorization: `Basic ${btoa(`vaxon:${tool.password}`)}`,
      "content-type": "application/json",
      ...(header === undefined ? {} : { [LeanPick.HEADER]: header }),
    },
    body: JSON.stringify(body),
  })
  expect(response.ok).toBe(true)
  await tool.api("POST", `/api/experimental/session/${session}/wait`)
}

const header = LeanPick.headers(picked)[LeanPick.HEADER]!

for (const store of ["", "delayed", "failing"])
  test(`the first request of \`vaxon run --model\` goes to that model${store && `, with the storing ${store}`}`, async () => {
    const { provider, tool } = await start(store)
    const run = await tool.run(["run", "--server", tool.url, "--model", "test/picked", "hello"])
    expect(run).toMatchObject({ code: 0 })
    expect(models(provider)).toEqual(["picked"])
  })

test("a default is no pick, and a pick stays with its session, also after a restart", async () => {
  const { provider, tool, options } = await start()
  expect(await tool.run(["run", "--server", tool.url, "hello"])).toMatchObject({ code: 0 })
  const session = await tool.createSession({ model: picked })
  await send(tool, session, "prompt", { text: "one" }, header)
  await tool.end()
  const again = await TestTool.start({ ...options, home: tool.home })
  open.push(again.end)
  await send(again, session, "prompt", { text: "two" })
  await send(again, await again.createSession({ model: picked }), "prompt", { text: "other" })
  expect(models(provider)).toEqual(["routed", "picked", "picked", "routed"])
})

test("a slash command and a model committed without a message carry a pick; an unusable one is ignored", async () => {
  const { provider, tool } = await start()
  const command = { name: "review", text: "the login page" }
  const first = await tool.createSession({ model: picked })
  await send(tool, first, "command", command, header)
  await send(tool, first, "command", command)
  await send(tool, await tool.createSession({ model: picked }), "command", command)
  const committed = await tool.createSession()
  await send(tool, committed, "model", { model: picked }, header)
  await send(tool, committed, "prompt", { text: "hello" })
  for (const value of ["%zz", "no-provider", ""])
    await send(tool, await tool.createSession({ model: picked }), "prompt", { text: "hello" }, value)
  expect(models(provider)).toEqual(["picked", "picked", "routed", "picked", "routed", "routed", "routed"])
  // It stays between the interface and the engine.
  const stored = await tool.api("GET", `/api/session/${first}/message`)
  const seen = JSON.stringify([stored, provider.requests, await tool.api("GET", "/openapi.json")])
  expect(seen).toContain("/api/session/{sessionID}/prompt")
  expect(seen).not.toMatch(/picked-model|test%2Fpicked|test\/picked/i)
})

test("with the router off a pick changes no request and is not kept", async () => {
  const { provider, tool } = await start("", "off")
  const sessions = [await tool.createSession({ model: picked }), await tool.createSession({ model: picked })]
  await send(tool, sessions[0]!, "prompt", { text: "hello" })
  await send(tool, sessions[1]!, "prompt", { text: "hello" }, header)
  const [plain, marked] = work(provider).map((request, index) =>
    // The values of some headers name the one request.
    JSON.stringify([request.path, Object.keys(request.headers), request.body]).replaceAll(sessions[index]!, "SESSION"),
  )
  expect(models(provider)).toEqual(["picked", "picked"])
  expect(marked).toBe(plain!)

  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  const input = { target: "user", path: ["router", "mode"], value: "fixed" }
  await tool.api("POST", `/api/rpc/vaxon.lean/set?${at}`, { input })
  // The stand-in is registered a moment after its switch goes on.
  const end = Date.now() + 10_000
  while (models(provider).at(-1) !== "routed" && Date.now() < end) {
    await Bun.sleep(100)
    await send(tool, sessions[1]!, "prompt", { text: "again" })
  }
  expect(models(provider).at(-1)).toBe("routed")
})
