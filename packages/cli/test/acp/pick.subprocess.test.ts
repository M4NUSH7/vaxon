import { describe, expect, test } from "bun:test"
import { createAcpFixture, expectOk, initialize, newSession } from "./subprocess"

describe.concurrent("acp model pick subprocess", () => {
  const send = async (change?: { readonly configId: string; readonly value: string }) => {
    await using fixture = await createAcpFixture({
      settings: {
        lean: {
          router: { mode: "auto", strong: "test/test-model#high" },
          decision: { chain: ["test/test-decision"] },
        },
      },
    })
    const acp = fixture.spawn()
    await initialize(acp)
    const { sessionId } = await newSession(acp, fixture.home)
    if (change) expectOk(await acp.request("session/set_config_option", { sessionId, ...change }))
    expectOk(await acp.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "add a button" }] }))
    // Only the work itself has tools; a title has none.
    return fixture.llm.requests
      .filter((body): body is { model: string; tools: unknown[] } => !!(body as { tools?: unknown[] }).tools?.length)
      .map((body) => body.model)
  }

  test("a model chosen in the editor stays with the router on", async () => {
    expect(await send({ configId: "model", value: "test/second-model" })).toEqual(["second-model"])
  }, 60_000)

  test("a default is no pick, and neither is a mode chosen in the editor", async () => {
    expect(await send()).toEqual(["test-model"])
    expect(await send({ configId: "mode", value: "plan" })).toEqual(["test-model"])
  }, 60_000)
})
