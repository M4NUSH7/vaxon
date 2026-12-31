import { afterEach, expect, test } from "bun:test"
import path from "node:path"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

async function ask(lean: Record<string, unknown>) {
  const one = FakeProvider.start()
  const two = FakeProvider.start()
  open.push(one.stop, two.stop)
  const tool = await TestTool.start({
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: {
        test: one.settings(["test-model", "strong-model"], ["first"]),
        other: two.settings([], ["second"]),
      },
      // The probe stands in the place of this feature, so that it is there whatever the other switches say.
      lean: { edits: { enabled: true }, ...lean },
    },
    preload: path.join(import.meta.dir, "fixture/decisions/probe.ts"),
  })
  open.push(tool.stop)
  const send = async () => {
    await tool.prompt(await tool.createSession(), "hello")
    const read = (name: string) => Bun.file(path.join(tool.project, name))
    const lines = (await read("lines.jsonl").exists()) ? await read("lines.jsonl").text() : ""
    return {
      decided: await read("asked.json").json(),
      lines: lines
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    }
  }
  const decisions = () => [one, two].map((provider) => provider.requests.filter((item) => item.kind === "decision"))
  return { one, two, send, decisions }
}

const chain = ["test/first", "other/second"]

test("with the router and the memory off there is nobody to ask and no decision model is called", async () => {
  const tool = await ask({ decision: { chain } })
  const { decided, lines } = await tool.send()
  expect(decided).toBeNull()
  expect(lines).toEqual([])
  expect(tool.decisions()).toEqual([[], []])
})

test("a refusing first decision model leaves the question to the second one, without any secret", async () => {
  const tool = await ask({ router: { mode: "fixed" }, decision: { chain } })
  tool.one.script([], [{ status: 400, text: "not today" }])
  tool.two.script([], [{ chances: { "test/cheap": 0.8, "test/strong": 0.3 } }])
  const { decided, lines } = await tool.send()
  expect(decided).toMatchObject({
    chosen: "test/cheap",
    weights: { "test/cheap": 0.8, "test/strong": 0.3 },
    answeredBy: "other/second",
    source: "decision",
  })
  expect(decided.attempts.map((attempt: { result: string }) => attempt.result)).toEqual(["error", "ok"])
  expect(lines).toMatchObject([{ kind: "decision", id: decided.id, chosen: "test/cheap" }])
  const sent = JSON.stringify(tool.decisions().map((requests) => requests.map((request) => request.body)))
  expect(sent).toContain("[removed]")
  expect(sent).not.toContain("sk-made-up")
})

test("when both decision models refuse, the strong model answers the same questions", async () => {
  const tool = await ask({ router: { mode: "fixed", strong: "test/strong-model" }, decision: { chain } })
  const answer = { text: '{"weights":{"test/cheap":0.1,"test/strong":0.9}}' }
  tool.one.script((request) => {
    if (request.kind === "decision") return { status: 400, text: "no" }
    return request.body.model === "strong-model" ? answer : { text: "done" }
  })
  tool.two.script([], [{ status: 400, text: "no" }])
  const { decided, lines } = await tool.send()
  expect(decided).toMatchObject({ chosen: "test/strong", answeredBy: "test/strong-model", source: "strong" })
  expect(lines).toMatchObject([
    { kind: "model", purpose: "decision_fallback", model: "test/strong-model", status: "ok" },
    { kind: "decision", source: "strong" },
  ])
  const asked = tool.one.requests.find((request) => request.body.model === "strong-model")!
  expect(JSON.stringify(asked.body)).not.toContain("sk-made-up")
})
