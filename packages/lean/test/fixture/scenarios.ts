import { FakeProvider } from "../../src/testing/provider"
import { TestTool } from "../../src/testing/tool"
import { startTree, type Tree } from "./tree"

/** Requests of one scenario; long system texts and tool lists are kept once, in `parts`. */
export interface Recording {
  readonly parts: Record<string, unknown>
  readonly scenarios: Record<string, ReadonlyArray<{ kind: string; headers: Record<string, string>; body: unknown }>>
}

// Differ on every run or connection and say nothing about what the model receives.
const VOLATILE = ["accept-encoding", "b3", "connection", "content-length", "host", "traceparent"]

// With the first value the model calls most tools from a script; with the second one it calls each of them directly.
export const MODES = { default: undefined, direct: "-full_codemode" } as const

/**
 * Runs a plain turn with its title, a tool call, a subagent and a compaction, and returns every request sent.
 * With `tree` it runs the tool of that source tree instead of this one.
 */
export async function record(mode: keyof typeof MODES, lean?: unknown, tree?: Tree): Promise<Recording> {
  const provider = FakeProvider.start()
  const options: TestTool.Options = {
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: provider.settings() },
      ...(lean === undefined ? {} : { lean }),
    },
    files: { "notes.txt": "first line\nsecond line\n" },
    env: { [`${tree?.variables ?? "VAXON_"}FLAGS`]: MODES[mode] },
  }
  const tool = await (tree ? startTree(tree, options) : TestTool.start(options))
  const recording: { parts: Record<string, unknown>; scenarios: Record<string, any[]> } = { parts: {}, scenarios: {} }
  const taken = { count: 0 }
  // Requests that `beside` names are sent while the others go on, so they are listed last.
  const take = async (
    name: string,
    expected: number,
    beside: (request: FakeProvider.Request) => boolean | undefined = (request) => request.kind === "title",
  ) => {
    const until = Date.now() + 20_000
    while (provider.requests.length < taken.count + expected && Date.now() < until) await Bun.sleep(50)
    // A request too many must be seen as well.
    await Bun.sleep(300)
    const requests = provider.requests.slice(taken.count)
    taken.count = provider.requests.length
    recording.scenarios[name] = [
      ...requests.filter((request) => !beside(request)),
      ...requests.filter((request) => beside(request)),
    ].map((request) => normalize(request, tool, recording.parts))
  }
  try {
    const plain = await tool.createSession()
    provider.script([{ text: "Hello there" }])
    await tool.prompt(plain, "hello")
    await take("plain turn and title", 2)

    const titled = (title: string) => tool.createSession({ title })
    const call = await titled("Tool call")
    provider.script([
      mode === "direct"
        ? { tools: [{ id: "call_read", name: "read", input: { path: "notes.txt" } }] }
        : {
            tools: [
              { id: "call_read", name: "execute", input: { code: 'return await tools.read({ path: "notes.txt" })' } },
            ],
          },
      { text: "Read it" },
    ])
    await tool.prompt(call, "read notes.txt")
    await take("tool call", 2)

    const parent = await titled("Subagent")
    const answers = [
      {
        tools: [
          {
            id: "call_agent",
            name: "subagent",
            input: { agent: "explore", description: "Look", prompt: "Look around" },
          },
        ],
      },
      { text: "Waiting" },
      { text: "It found nothing" },
    ]
    const child = (request: FakeProvider.Request) =>
      request.body.messages?.some((message) => FakeProvider.textOf(message.content).startsWith("You are a subagent"))
    // The child runs beside its parent. Its late answer keeps the order: the parent goes idle, then the result wakes it.
    provider.script((request) =>
      child(request) ? { text: "Found nothing", delayMs: 1500 } : (answers.shift() ?? { text: "one too many" }),
    )
    await tool.prompt(parent, "start an agent")
    await take("subagent", 4, child)

    provider.script([{ text: "Next answer" }])
    await tool.api("POST", `/api/session/${call}/compact`, {})
    await tool.api("POST", `/api/experimental/session/${call}/wait`)
    await tool.prompt(call, "go on")
    await take("compaction and the turn after it", 2)
    return recording
  } finally {
    await tool.stop()
    await provider.stop()
  }
}

function normalize(request: FakeProvider.Request, tool: { readonly home: string }, parts: Record<string, unknown>) {
  const clean = <T>(value: T): T => JSON.parse(cleanText(JSON.stringify(value), tool.home))
  const body = clean(request.body)
  const share = (value: unknown) => {
    const text = JSON.stringify(value)
    if (text.length < 500) return value
    const key = `part-${Bun.hash(text).toString(16)}`
    parts[key] = value
    return key
  }
  return {
    kind: request.kind,
    headers: clean(Object.fromEntries(Object.entries(request.headers).filter(([name]) => !VOLATILE.includes(name)))),
    body: {
      ...body,
      messages: body.messages?.map((message) => ({ ...message, content: share(message.content) })),
      ...(body.tools ? { tools: body.tools.map((item) => share(item)) } : {}),
    },
  }
}

function cleanText(text: string, home: string) {
  const escaped = JSON.stringify(home).slice(1, -1)
  return text
    .replaceAll(escaped, "<home>")
    .replaceAll(home.replaceAll("\\", "/"), "<home>")
    .replace(/<home>[^"\s<>]*/g, (path) => path.replaceAll("\\\\", "/"))
    .replace(/\b(ses|msg|prt|call|job|evt)_[0-9a-zA-Z]{16,}/g, "<$1 id>")
    .replace(/\b[0-9a-f]{40}\b/g, "<hash>")
    .replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} \d{2} \d{4}\b/g, "<date>")
}
