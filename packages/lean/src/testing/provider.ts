export * as FakeProvider from "./provider.js"

/** One scripted answer of the fake provider. Without any field it is an empty text answer. */
export interface Answer {
  readonly text?: string
  readonly reasoning?: string
  readonly tools?: ReadonlyArray<{ readonly name: string; readonly input: unknown; readonly id?: string }>
  readonly usage?: { readonly input?: number; readonly cached?: number; readonly output?: number }
  /** Waits before the first byte, to test time limits. */
  readonly delayMs?: number
  /** Answers with this HTTP status and `text` as the error message. */
  readonly status?: number
  /** Answer of a decision model by question name: a chance for yes/no, or one per label; 0.5 or equal shares if missing. */
  readonly chances?: Readonly<Record<string, number | Readonly<Record<string, number>>>>
}

export interface Request {
  /** Place in the order of arrival, from 0. */
  readonly index: number
  readonly method: string
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: Body
  /** What the engine asks for, read from the request itself. */
  readonly kind: "work" | "title" | "summary" | "decision"
}

export interface Body {
  readonly model?: string
  readonly messages?: ReadonlyArray<{ readonly role: string; readonly content?: unknown }>
  readonly tools?: ReadonlyArray<{ readonly function: { readonly name: string } }>
  readonly questions?: Readonly<Record<string, { readonly type: string; readonly criteria?: unknown }>>
  readonly [key: string]: unknown
}

/** A list is used up in order by "work" requests; a function decides for every request. */
export type Script = ReadonlyArray<Answer> | ((request: Request) => Answer | Promise<Answer>)

export interface Provider {
  /** Base address for `settings.baseURL` of an OpenAI-compatible provider. */
  readonly url: string
  readonly requests: ReadonlyArray<Request>
  /** Replaces the script; a list starts at its first answer. `decisions` are used up by decision requests. */
  readonly script: (script: Script, decisions?: ReadonlyArray<Answer>) => void
  /** The settings of a provider with this address: one model id per entry, and those that only take decisions. */
  readonly settings: (
    models?: ReadonlyArray<string>,
    decisionModels?: ReadonlyArray<string>,
  ) => Readonly<Record<string, unknown>>
  readonly stop: () => Promise<void>
}

/** Uses the headings the engine checks for; any other text makes it ask a second time. */
const SUMMARY = "## Objective\n- Test summary\n\n## Next Move\n1. (none)"

/** Starts an OpenAI-compatible provider on this PC that answers from a script and keeps every request. */
export function start(initial: Script = []): Provider {
  const requests: Request[] = []
  const state = { script: initial, used: 0, decisions: [] as ReadonlyArray<Answer>, decided: 0 }
  const answer = (request: Request) => {
    if (typeof state.script === "function") return state.script(request)
    if (request.kind === "decision") return state.decisions[state.decided++] ?? {}
    if (request.kind === "title") return { text: "Test title" }
    if (request.kind === "summary") return { text: SUMMARY }
    return state.script[state.used++] ?? { text: "done" }
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(incoming) {
      const body = (await incoming.json().catch(() => ({}))) as Body
      const request: Request = {
        index: requests.length,
        method: incoming.method,
        path: new URL(incoming.url).pathname,
        headers: Object.fromEntries(incoming.headers),
        body,
        kind: body.questions ? "decision" : kindOf(body),
      }
      requests.push(request)
      const result = await answer(request)
      if (result.delayMs) await Bun.sleep(result.delayMs)
      if (result.status)
        return Response.json({ error: { message: result.text ?? "failed" } }, { status: result.status })
      if (request.kind === "decision") return Response.json(decide(result, body))
      return new Response(stream(result, request), { headers: { "content-type": "text/event-stream" } })
    },
  })
  const url = `http://127.0.0.1:${server.port}/v1`
  return {
    url,
    requests,
    script: (next, decisions = []) => Object.assign(state, { script: next, used: 0, decisions, decided: 0 }),
    settings: (models = ["test-model"], decisionModels = []) => ({
      name: "Test",
      package: "aisdk:@ai-sdk/openai-compatible",
      settings: { apiKey: "test-key", baseURL: url },
      models: Object.fromEntries([
        ...models.map((id) => [
          id,
          {
            name: id,
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: { input: 0, output: 0 },
            limit: { context: 100_000, output: 10_000 },
          },
        ]),
        ...decisionModels.map((id) => [
          id,
          {
            name: id,
            type: "decision",
            package: "@vaxon/ai/providers/openai-compatible/decisions",
            limit: { context: 100_000, output: 1_000 },
          },
        ]),
      ]),
    }),
    stop: () => server.stop(true),
  }
}

function kindOf(body: Body): Request["kind"] {
  const messages = body.messages ?? []
  if (textOf(messages[0]?.content).startsWith("You name conversations")) return "title"
  // A summary after an earlier one is asked for in other words.
  const asks = ["You MUST summarize the conversation", "Update the existing checkpoint"]
  if (messages.some((message) => asks.some((ask) => textOf(message.content).startsWith(ask)))) return "summary"
  return "work"
}

function decide(answer: Answer, body: Body) {
  const answers = Object.entries(body.questions ?? {}).map(([name, question]) => {
    const given = answer.chances?.[name]
    if (question.type === "noul") return [name, { type: "noul", noul: typeof given === "number" ? given : 0.5 }]
    // Levels of a score are named by their place; labels of a choice by themselves.
    const labels = Object.keys(question.criteria ?? {})
    const probabilities: Readonly<Record<string, number>> =
      typeof given === "object" ? given : Object.fromEntries(labels.map((label) => [label, 1 / labels.length]))
    const best = Object.keys(probabilities).reduce((top, label) =>
      probabilities[label]! > probabilities[top]! ? label : top,
    )
    const confidence = probabilities[best]
    if (question.type === "score") return [name, { type: "score", score: Number(best), probabilities, confidence }]
    return [name, { type: "choice", choice: best, probabilities, confidence }]
  })
  return {
    model: body.model ?? "",
    answers: Object.fromEntries(answers),
    usage: { input_tokens: answer.usage?.input ?? 10, output_tokens: answer.usage?.output ?? 1 },
  }
}

/** The text of a message, whether it was sent as one string or as parts. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part: { text?: unknown }) => (typeof part.text === "string" ? part.text : "")).join("\n")
}

function stream(answer: Answer, request: Request) {
  const usage = {
    prompt: answer.usage?.input ?? 10,
    cached: answer.usage?.cached ?? 0,
    output: answer.usage?.output ?? 1,
  }
  const deltas = [
    ...(answer.reasoning ? [{ reasoning_content: answer.reasoning }] : []),
    ...(answer.text ? [{ content: answer.text }] : []),
    ...(answer.tools ?? []).map((tool, index) => ({
      tool_calls: [
        {
          index,
          id: tool.id ?? `call_${request.index}_${index}`,
          type: "function",
          function: { name: tool.name, arguments: JSON.stringify(tool.input) },
        },
      ],
    })),
  ]
  const chunks = [
    ...deltas.map((delta) => ({ choices: [{ delta: { role: "assistant", ...delta }, finish_reason: null }] })),
    { choices: [{ delta: {}, finish_reason: answer.tools?.length ? "tool_calls" : "stop" }] },
    {
      choices: [],
      usage: {
        prompt_tokens: usage.prompt,
        completion_tokens: usage.output,
        total_tokens: usage.prompt + usage.output,
        prompt_tokens_details: { cached_tokens: usage.cached },
      },
    },
  ]
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`
}
