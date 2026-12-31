import { expect, test } from "bun:test"
import path from "node:path"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { json } from "./fixture/tui-client"

const directory = "/tmp/vaxon/packages/tui"
const location = {
  directory,
  project: { id: "project", directory: "/tmp/vaxon", canonical: "/tmp/vaxon" },
}

// The session's model is gone from the catalog, as a gateway's discovered models are after signing out.
async function launch(provider: { id: string; name: string; experimental?: { identity: string } }) {
  const prompts: string[] = []
  const session = {
    id: "ses_signed_out",
    title: "Signed out",
    projectID: "project",
    location: { directory },
    agent: "build",
    model: { providerID: provider.id, id: "chat" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
  }
  const setup = await createAppFixture({
    config: { animations: false },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [provider] })
      if (url.pathname === "/api/model") return json({ location, data: [] })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/prompt` && request.method === "POST") {
        prompts.push(session.id)
        return json({ data: {} })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      return undefined
    },
  })
  return { setup, prompts }
}

test("sends the prompt when the unavailable model's provider uses an identity, so the server asks for its sign-in", async () => {
  const run = await launch({ id: "litellm", name: "LiteLLM", experimental: { identity: "acme" } })
  await using setup = run.setup

  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("chat (unavailable)"))
  await setup.mockInput.typeText("hello")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => run.prompts.length === 1)
  expect(setup.captureCharFrame()).not.toContain("Model unavailable")
})

test("keeps an unavailable model's prompt when its provider uses no identity", async () => {
  const run = await launch({ id: "demo", name: "Demo" })
  await using setup = run.setup

  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("chat (unavailable)"))
  await setup.mockInput.typeText("hello")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Model unavailable"))
  expect(run.prompts).toEqual([])
})

/** A session of `build`, which has no model of its own, next to `plan`, which has one. F2 picks the next recent model. */
async function agents() {
  const picks: (string | null)[] = []
  const state = await tmpdir()
  const recent = ["first", "second"].map((modelID) => ({ providerID: "demo", modelID }))
  await Bun.write(path.join(state.path, "model.json"), JSON.stringify({ recent }))
  const session = {
    id: "ses_agents",
    title: "Agents",
    projectID: "project",
    location: { directory },
    agent: "build",
    model: { providerID: "demo", id: "first" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
  }
  const setup = await createAppFixture({
    config: { animations: false },
    args: { sessionID: session.id },
    state: state.path,
    fetch: async (url, request) => {
      if (url.pathname === "/api/agent")
        return json({
          location,
          data: [
            { id: "build", mode: "primary", hidden: false, permissions: [] },
            { id: "plan", mode: "primary", hidden: false, permissions: [], model: { providerID: "demo", id: "own" } },
          ],
        })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: ["first", "second", "own"].map((id) => ({ id, providerID: "demo", name: `Model ${id}`, variants: [] })),
        })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/prompt` && request.method === "POST") {
        picks.push(request.headers.get("x-vaxon-picked-model"))
        return json({ data: {} })
      }
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      return undefined
    },
  })
  const shown = (name: string) => setup.waitForFrame((frame) => frame.includes(`Model ${name}`))
  await setup.ready
  await shown("first")
  return {
    picks,
    pick: async () => {
      setup.mockInput.pressKey("F2")
      await shown("second")
    },
    next: async (name: string) => {
      setup.mockInput.pressTab({ shift: true })
      await shown(name)
    },
    send: async () => {
      await setup.mockInput.typeText("hello")
      setup.mockInput.pressEnter()
      await setup.waitForFrame(() => picks.length === 1)
    },
    [Symbol.asyncDispose]: async () => {
      await setup[Symbol.asyncDispose]()
      await state[Symbol.asyncDispose]()
    },
  }
}

test("an agent's own model is no pick, although the agent before it had one", async () => {
  await using run = await agents()
  await run.pick()
  await run.next("own")
  await run.send()
  expect(run.picks).toEqual([null])
})

test("a pick that was not sent yet is still one after a look at an agent with a model of its own", async () => {
  await using run = await agents()
  await run.pick()
  await run.next("own")
  await run.next("second")
  await run.send()
  expect(run.picks).toEqual(["demo%2Fsecond"])
})
