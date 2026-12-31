import { expect, test } from "bun:test"
import { agent, model, renderLocal, session } from "./fixture/local"

const start = async () => {
  const setup = await renderLocal({
    models: [model("first", ["low", "high"]), model("second"), model("third")],
    agents: [agent("build"), agent("plan")],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
  })
  const local = setup.local
  const open = async () => {
    setup.route.navigate({ type: "session", sessionID: "ses_first" })
    await setup.data.session.sync("ses_first")
  }
  /** What the engine announces when something else, such as the router, set the model. */
  const selected = async (id: string, variant?: string) => {
    setup.events.emit({
      id: `evt_${crypto.randomUUID()}`,
      type: "session.model.selected",
      created: 2,
      durable: { aggregateID: "ses_first", seq: 2, version: 1 },
      data: { sessionID: "ses_first", model: { providerID: "provider", id, ...(variant ? { variant } : {}) } },
    })
    await setup.waitFor(async () => {
      await Bun.sleep(10)
      const current = setup.data.session.get("ses_first")?.model
      return current?.id === id && current.variant === variant
    })
  }
  return { setup, local, open, selected }
}

test("a default is no pick; a model, an effort and the same model again are", async () => {
  const { setup, local, open } = await start()
  await using _ = setup
  expect(local.model.selection()).toMatchObject({ modelID: "first" })
  expect(local.model.picked()).toBe(false)
  local.model.variant.set("high")
  expect(local.model.picked()).toBe(true)
  await open()
  expect(local.model.picked("ses_first")).toBe(false)
  local.model.set({ providerID: "provider", modelID: "first" })
  expect(local.model.picked("ses_first")).toBe(true)
})

test("what the router sets is no pick on the next turn, not for another agent and not in the next session", async () => {
  const { setup, local, open, selected } = await start()
  await using _ = setup
  await open()
  local.model.set({ providerID: "provider", modelID: "first" })
  await selected("second")
  expect(local.model.selection("ses_first")).toMatchObject({ modelID: "second" })
  expect(local.model.picked("ses_first")).toBe(false)
  // Going back to the model that was picked once is the router's choice as well.
  await selected("first", "high")
  await selected("first")
  expect(local.model.picked("ses_first")).toBe(false)
  local.agent.set("plan")
  expect(local.model.selection("ses_first")).toMatchObject({ modelID: "first" })
  expect(local.model.picked("ses_first")).toBe(false)
  const carried = local.model.current()!
  const picked = local.model.picked()
  setup.route.navigate({ type: "home" })
  local.model.set(carried, { picked })
  expect(local.model.picked()).toBe(false)
})

test("a pick that is not sent yet stays when the router sets another model, and stays with its agent", async () => {
  const { setup, local, open, selected } = await start()
  await using _ = setup
  await open()
  local.model.set({ providerID: "provider", modelID: "third" })
  await selected("second")
  expect(local.model.selection("ses_first")).toMatchObject({ modelID: "third" })
  expect(local.model.picked("ses_first")).toBe(true)
  local.agent.set("plan")
  expect(local.model.selection("ses_first")).toMatchObject({ modelID: "first" })
  expect(local.model.picked("ses_first")).toBe(false)
  local.agent.set("build")
  expect(local.model.selection("ses_first")).toMatchObject({ modelID: "third" })
  expect(local.model.picked("ses_first")).toBe(true)
})
