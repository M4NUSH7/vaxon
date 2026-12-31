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
async function start(store = "", mode = "fixed", script: FakeProvider.Script = () => ({ text: "done" })) {
  const provider = FakeProvider.start(script)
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

async function rpc(tool: TestTool.Tool, method: string, input: unknown) {
  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  return (await tool.api("POST", `/api/rpc/vaxon.lean/${method}?${at}`, { input })).output
}

const holds = async (tool: TestTool.Tool, session: string) =>
  (await rpc(tool, "status", { sessionID: session })).picked as string | undefined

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

const fork = async (tool: TestTool.Tool, session: string): Promise<string> =>
  (await tool.api("POST", `/api/session/${session}/fork`, {})).data.id

for (const store of ["", "failing"])
  test(`a fork takes over the pick for a message sent at once${store && `, with the storing ${store}`}`, async () => {
    const { provider, tool } = await start(store)
    const session = await tool.createSession({ model: picked })
    await send(tool, session, "prompt", { text: "one" }, header)
    const forked = await fork(tool, session)
    await send(tool, forked, "prompt", { text: "two" })
    await send(tool, await fork(tool, forked), "prompt", { text: "three" })
    expect(models(provider)).toEqual(["picked", "picked", "picked"])
  })

test("the pick of a fork outlives a restart and the session it came from", async () => {
  const { provider, tool, options } = await start()
  const session = await tool.createSession({ model: picked })
  await send(tool, session, "prompt", { text: "one" }, header)
  const forked = await fork(tool, session)
  await tool.api("DELETE", `/api/session/${session}`)
  await tool.end()
  const again = await TestTool.start({ ...options, home: tool.home })
  open.push(again.end)
  await send(again, forked, "prompt", { text: "two" })
  expect(models(provider)).toEqual(["picked", "picked"])
})

test("a side thread keeps the pick of its session", async () => {
  const { provider, tool } = await start()
  const session = await tool.createSession({ model: picked })
  await send(tool, session, "prompt", { text: "one" }, header)
  const side = await tool.api("POST", `/api/experimental/session/${session}/side`, { question: "why" })
  await tool.api("POST", `/api/experimental/session/${side.data.id}/wait`)
  expect(models(provider)).toEqual(["picked", "picked"])
})

test("a pick made after the fork stays with its own session", async () => {
  const { provider, tool } = await start()
  const session = await tool.createSession()
  await send(tool, session, "prompt", { text: "one" })
  const forked = await fork(tool, session)
  await send(tool, session, "model", { model: picked }, header)
  // Off the routed model, so that only a router that is still free to choose brings it back.
  await send(tool, forked, "model", { model: { providerID: "test", id: "default" } })
  await send(tool, forked, "prompt", { text: "two" })
  await send(tool, session, "prompt", { text: "three" })
  expect(models(provider)).toEqual(["routed", "routed", "picked"])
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

for (const store of ["", "failing"])
  test(`a pick that was given back leaves the next message to the router${store && `, with the storing ${store}`}`, async () => {
    const { provider, tool } = await start(store)
    const session = await tool.createSession({ model: picked })
    await send(tool, session, "prompt", { text: "one" }, header)
    expect(await holds(tool, session)).toBe("test/picked")
    expect(await holds(tool, await tool.createSession({ model: picked }))).toBeUndefined()
    await rpc(tool, "release", { sessionID: session })
    expect(await holds(tool, session)).toBeUndefined()
    await send(tool, session, "prompt", { text: "two" })
    expect(models(provider)).toEqual(["picked", "routed"])
  })

test("a pick that was given back stays so after a restart and in a fork", async () => {
  const { provider, tool, options } = await start()
  const session = await tool.createSession({ model: picked })
  await send(tool, session, "prompt", { text: "one" }, header)
  await rpc(tool, "release", { sessionID: session })
  const forked = await fork(tool, session)
  await tool.end()
  const again = await TestTool.start({ ...options, home: tool.home })
  open.push(again.end)
  await send(again, session, "prompt", { text: "two" }, header)
  await send(again, forked, "prompt", { text: "three" })
  expect(models(provider)).toEqual(["picked", "routed", "routed"])
})

test("a fork gives back the pick of its parent for itself only", async () => {
  const { provider, tool } = await start()
  const session = await tool.createSession({ model: picked })
  await send(tool, session, "prompt", { text: "one" }, header)
  const forked = await fork(tool, session)
  await rpc(tool, "release", { sessionID: forked })
  await send(tool, forked, "prompt", { text: "two" })
  await send(tool, session, "prompt", { text: "three" })
  expect(models(provider)).toEqual(["picked", "routed", "picked"])
})

test("an interface that repeats a pick that was given back does not bring it back, a new pick counts", async () => {
  const { provider, tool } = await start()
  const other = LeanPick.headers({ providerID: "test", id: "default" })[LeanPick.HEADER]!
  const first = await tool.createSession({ model: picked })
  await send(tool, first, "prompt", { text: "one" }, header)
  await rpc(tool, "release", { sessionID: first })
  await send(tool, first, "prompt", { text: "two" }, header)
  expect(models(provider)).toEqual(["picked", "routed"])
  // The router moved the session to another model, so the same name is a new pick now.
  await send(tool, first, "model", { model: picked })
  await send(tool, first, "prompt", { text: "three" }, header)
  expect(models(provider).at(-1)).toBe("picked")
  const second = await tool.createSession({ model: picked })
  await send(tool, second, "prompt", { text: "one" }, header)
  await rpc(tool, "release", { sessionID: second })
  await send(tool, second, "model", { model: { providerID: "test", id: "default" } }, other)
  await send(tool, second, "prompt", { text: "two" })
  expect(models(provider).slice(-2)).toEqual(["picked", "default"])
})

test("a running turn keeps its model when the pick is given back", async () => {
  const asked = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const { provider, tool } = await start("", "fixed", async (request) => {
    if (request.kind !== "work" || request.body.messages?.some((message) => message.role === "tool"))
      return { text: "done" }
    asked.resolve()
    await released.promise
    return { tools: [{ name: "glob", input: { pattern: "*" } }] }
  })
  const session = await tool.createSession({ model: picked })
  const turn = send(tool, session, "prompt", { text: "one" }, header)
  await asked.promise
  await rpc(tool, "release", { sessionID: session })
  released.resolve()
  await turn
  expect(models(provider)).toEqual(["picked", "picked"])
  await send(tool, session, "prompt", { text: "two" })
  expect(models(provider)).toEqual(["picked", "picked", "routed"])
})

test("no tool that a model gets can give a pick back", async () => {
  const code = `
    const tried = []
    for (const run of [
      () => tools.vaxon.lean.release({ sessionID: "SESSION" }),
      () => tools["vaxon.lean"].release({ sessionID: "SESSION" }),
      () => tools.lean.release({ sessionID: "SESSION" }),
      () => tools.release({ sessionID: "SESSION" }),
    ]) {
      try { await run(); tried.push("ran") } catch { tried.push("refused") }
    }
    return { tried, found: await search("release the picked model to the router vaxon.lean") }`
  const id = { value: "" }
  const input = { sessionID: "SESSION" }
  const { provider, tool } = await start("", "fixed", (request) =>
    request.kind !== "work" || request.body.messages?.some((message) => message.role === "tool")
      ? { text: "done" }
      : {
          tools: [
            { name: "execute", input: { code: code.replaceAll("SESSION", id.value) } },
            ...["release", "vaxon.lean.release", "vaxon_lean_release"].map((name) => ({
              name,
              input: { ...input, sessionID: id.value },
            })),
          ],
        },
  )
  id.value = await tool.createSession({ model: picked })
  await send(tool, id.value, "prompt", { text: "one" }, header)
  const [first, second] = work(provider)
  const offered = first!.body.tools!.map((item) => item.function.name)
  expect(offered).toContain("execute")
  expect(offered.filter((name) => /release|lean/i.test(name))).toEqual([])
  const answers = second!.body.messages!.filter((message) => message.role === "tool")
  expect(answers).toHaveLength(4)
  // The code ran, and each of its four ways ended in an error.
  expect(JSON.stringify(answers[0]).match(/refused/g)).toHaveLength(4)
  expect(JSON.stringify(answers[0])).not.toMatch(/\bran\b|vaxon\.lean/)
  expect(await holds(tool, id.value)).toBe("test/picked")
})
