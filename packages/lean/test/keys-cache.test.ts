import { expect, test } from "bun:test"
import path from "node:path"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"
import { Stable } from "./fixture/keys/stable"

/** Three messages of a person with tool calls between them, as one session sends them. */
async function session(lean: unknown, preload?: string) {
  const provider = FakeProvider.start()
  try {
    const tool = await TestTool.start({
      preload,
      settings: {
        model: "test/test-model",
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
        providers: { test: provider.settings() },
        ...(lean === undefined ? {} : { lean }),
      },
      files: { "notes.txt": "first line\n" },
    })
    try {
      const run = (code: string) => ({ tools: [{ name: "execute", input: { code } }] })
      provider.script([
        run('return await tools.read({ path: "notes.txt" })'),
        run('return await tools.write({ path: "more.txt", content: "second line" })'),
        { text: "Written" },
        { text: "Nothing to do" },
        run('return await tools.read({ path: "more.txt" })'),
        { text: "Read" },
      ])
      const id = await tool.createSession({ title: "Cache" })
      for (const text of ["read and write", "anything else?", "read it again"]) await tool.prompt(id, text)
    } finally {
      await tool.stop()
    }
    return provider.requests.filter((request) => request.kind === "work")
  } finally {
    await provider.stop()
  }
}

// Only features that may pick another model or need a decision model are left out.
const ON = {
  log: { enabled: true },
  keys: { enabled: true },
  edits: { enabled: true },
  output: { enabled: true },
  limits: { enabled: true },
  compaction_facts: { enabled: true },
  agents: { enabled: true },
  observability: { enabled: true },
}

for (const [name, lean] of [
  ["every switch off", undefined],
  ["the features switched on", ON],
] as const)
  test(`each request repeats the one before it unchanged, with ${name}`, async () => {
    const requests = await session(lean)
    expect(requests).toHaveLength(6)
    expect(Stable.throughout(requests)).toEqual([])
  })

test("a feature that changes the instructions from request to request is found", async () => {
  const requests = await session(ON, path.join(import.meta.dir, "fixture/keys/unstable.ts"))
  expect(requests).toHaveLength(6)
  expect(Stable.throughout(requests)).toEqual([1, 2, 3, 4, 5].map((index) => `request ${index}: messages[0] (system)`))
})

test("every part of a request that has to stay the same is compared", () => {
  const tool = (name: string) => ({ function: { name } })
  const before = {
    model: "a",
    temperature: 0,
    tools: [tool("read"), tool("write")],
    messages: [
      { role: "system", content: "Rules" },
      { role: "user", content: "hello" },
    ],
  }
  const more = [...before.messages, { role: "assistant", content: "hi" }, { role: "user", content: "next" }]
  expect(Stable.changed(before, { ...before, messages: more })).toEqual([])
  expect(Stable.changed(before, { ...before, model: "b", messages: more })).toEqual(["model"])
  expect(Stable.changed(before, { ...before, temperature: 1 })).toEqual(["temperature"])
  expect(Stable.changed(before, { ...before, extra: true })).toEqual(["extra"])
  // The same tools in another order are another beginning for the provider.
  expect(Stable.changed(before, { ...before, tools: before.tools.toReversed() })).toEqual(["tools"])
  expect(Stable.changed(before, { ...before, messages: more.slice(1) })).toEqual([
    "messages[0] (system)",
    "messages[1] (user)",
  ])
  expect(Stable.changed(before, { ...before, messages: before.messages.slice(0, 1) })).toEqual(["messages[1] (user)"])
})
