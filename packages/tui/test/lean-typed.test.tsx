import { afterEach, beforeEach, expect, test } from "bun:test"
import { LeanPick } from "@vaxon/lean/pick"
import { LeanSettings } from "@vaxon/lean/settings"
import { LeanTui } from "@vaxon/lean/tui"
import { LeanTyped } from "@vaxon/lean/typed"
import type { TuiInput } from "../src/app"
import { takeDraft } from "../src/component/prompt/draft-stash"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

type Body = Record<string, any>
type Answer = () => Response | Promise<Response>

const location = { directory, project: { id: "project", directory, canonical: directory } }
const done: Answer = () => json({ output: {} })

// Other tests can leave a draft that the next prompt box would restore.
beforeEach(() => void takeDraft(undefined))
afterEach(() => void takeDraft(undefined))

interface Options {
  log?: boolean
  args?: TuiInput["args"]
  typed?: Answer
  /** The lean settings never arrive. */
  unknown?: boolean
}

async function launch(options: Options = {}) {
  const calls: { name: string; session?: string; body: Body; header: string | null; pick: string | null }[] = []
  const switched: (string | null)[] = []
  let asked = 0
  const setup = await createAppFixture({
    args: options.args ?? {},
    config: { animations: false },
    fetch: async (url, request) => {
      const session = url.pathname.match(/^\/api\/session\/([^/]+)/)?.[1]
      const note = async (name: string) =>
        void calls.push({
          name,
          session,
          body: (await request.json()) as Body,
          header: request.headers.get(LeanTyped.HEADER),
          pick: request.headers.get(LeanPick.HEADER),
        })
      if (url.pathname === "/api/rpc/vaxon.lean/settings") {
        asked += 1
        if (options.unknown) return json({ type: "rpc.internal", message: "broken" }, { status: 500 })
        const settings = {
          ...LeanSettings.DEFAULTS,
          log: { ...LeanSettings.DEFAULTS.log, enabled: options.log ?? true },
        }
        return json({ output: { settings, problems: [] } })
      }
      if (url.pathname === "/api/rpc/vaxon.lean/typed") {
        await note("typed")
        return (options.typed ?? done)()
      }
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/command") return json({ location, data: [{ name: "review" }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model") {
        // A prompt from the command line waits for the models, so the settings are known when it goes out.
        while (options.args?.prompt && LeanTui.settingValue(["log", "enabled"]) === undefined) await Bun.sleep(5)
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      }
      if (url.pathname === "/api/session" && request.method === "POST")
        return json({ data: info((await request.json()) as Body) })
      const action = url.pathname.match(/^\/api\/session\/[^/]+\/(prompt|command|shell)$/)?.[1]
      if (action) {
        await note(action)
        return action === "prompt" ? json({ data: {} }) : new Response(null, { status: 204 })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (url.pathname.endsWith("/model") && session) switched.push(request.headers.get(LeanPick.HEADER))
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
      if (/^\/api\/session\/[^/]+$/.test(url.pathname)) return json({ data: info({ id: session }) })
      return undefined
    },
  })
  await setup.ready
  if (!options.args?.prompt) await setup.waitForFrame((frame) => frame.includes("Demo Model"))
  await setup.waitForFrame(
    () => asked > 0 && (options.unknown || LeanTui.settingValue(["log", "enabled"]) !== undefined),
  )
  /** By time and not by frames: a mark without an answer holds nothing back for longer than a second. */
  const until = async (ready: (frame: string) => boolean) => {
    const end = Date.now() + 5_000
    while (!ready(setup.captureCharFrame())) {
      if (Date.now() > end) throw new Error(`Timed out:\n${setup.captureCharFrame()}`)
      await Bun.sleep(10)
      await setup.renderOnce()
    }
  }
  const sent = (name: string) => calls.filter((call) => call.name === name)
  return {
    setup,
    calls,
    switched,
    sent,
    until,
    text: () => setup.renderer.currentFocusedEditor?.plainText,
    /** One key after the other, as a person types. */
    type: (text: string) => setup.mockInput.typeText(text, 3),
    enter: async (name = "prompt") => {
      const before = sent(name).length
      setup.mockInput.pressEnter()
      await until(() => sent(name).length > before)
      return sent(name).at(-1)!
    },
    [Symbol.asyncDispose]: () => setup[Symbol.asyncDispose](),
  }
}

const info = (record: Body) => ({
  ...record,
  location: { directory },
  projectID: "project",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
})

test("typed text is told to the log before the message, for the id the message has", async () => {
  await using run = await launch()
  await run.type("please fix the login page")
  const prompt = await run.enter()
  expect(prompt.body.text).toBe("please fix the login page")
  expect(run.calls.map((call) => call.name)).toEqual(["typed", "prompt"])
  expect(run.sent("typed")[0]!.body.input).toEqual({
    sessionID: prompt.session,
    messageID: prompt.body.id,
    text: "please fix the login page",
  })
})

test("with the log off nothing is sent", async () => {
  await using run = await launch({ log: false })
  await run.type("please fix it")
  await run.enter()
  expect(run.calls.map((call) => call.name)).toEqual(["prompt"])
})

for (const [name, typed] of [
  ["fails", () => json({ type: "rpc.internal", message: "broken" }, { status: 500 })],
  ["never answers", () => new Promise<Response>(() => {})],
] as [string, Answer][])
  test(`a mark that ${name} leaves the message as it is`, async () => {
    await using run = await launch({ typed })
    await run.type("please fix it")
    const prompt = await run.enter()
    expect(prompt.body).toMatchObject({ text: "please fix it", delivery: "steer" })
    expect(JSON.stringify(prompt.body)).not.toContain("typed")
    expect(run.setup.captureCharFrame()).not.toContain("Failed")
  })

for (const [name, text] of [
  ["short", "never delete tests"],
  ["long", "one\ntwo\nthree\nfour"],
] as const)
  test(`a ${name} paste is left out, also when it is all there is`, async () => {
    await using run = await launch()
    await run.setup.mockInput.pasteBracketedText(text)
    await run.until(() => run.text() !== "")
    expect((await run.enter()).body.text.trim()).toBe(text)
    expect(run.sent("typed")).toEqual([])

    await run.type("read ")
    await run.setup.mockInput.pasteBracketedText(text)
    await run.until(() => (run.text()?.length ?? 0) > 8)
    await run.type(" now")
    expect((await run.enter()).body.text).toContain(text)
    expect(run.sent("typed")[0]!.body.input.text.replace(/ +/g, " ")).toBe("read [pasted] now")
  })

test("a paste that a terminal sends as keys is not typed", async () => {
  await using run = await launch()
  await run.setup.mockInput.typeText("never delete the tests")
  await run.enter()
  expect(run.sent("typed")).toEqual([])
})

test("an own earlier message from the history is no new word", async () => {
  await using run = await launch()
  await run.type("fix it")
  await run.enter()
  await run.until(() => run.text() === "")
  run.setup.mockInput.pressArrow("up")
  await run.until(() => run.text() === "fix it")
  expect((await run.enter()).body.text).toBe("fix it")
  expect(run.sent("typed")).toHaveLength(1)
})

test("text from another program is left out and does not change the sense of the rest", async () => {
  await using run = await launch()
  run.setup.renderer.currentFocusedEditor!.insertText("do not")
  await run.type(" delete the tests")
  expect((await run.enter()).body.text).toBe("do not delete the tests")
  expect(run.sent("typed")[0]!.body.input.text).toBe("[filled in] delete the tests")
})

test("a prompt from the command line is not typed", async () => {
  await using run = await launch({ args: { prompt: "from the command line" } })
  await run.until(() => run.sent("prompt").length === 1)
  expect(run.sent("typed")).toEqual([])
})

test("a slash command gives what was typed, for the id its message gets", async () => {
  await using run = await launch()
  await run.type("/review the login page")
  const command = await run.enter("command")
  expect(command.body).toMatchObject({ name: "review", text: "the login page" })
  const mark = run.sent("typed")[0]!.body.input
  expect(mark).toMatchObject({ sessionID: command.session, text: "/review the login page" })
  expect(command.header).toBe(mark.messageID)
})

test("shell mode gives nothing", async () => {
  await using run = await launch()
  await run.type("!echo hi")
  expect((await run.enter("shell")).body.command).toBe("echo hi")
  expect(run.sent("typed")).toEqual([])
})

test("each message names a model picked by hand, also with the settings unknown, and a blank Enter commits the pick", async () => {
  await using run = await launch({ unknown: true, args: { model: "demo/model" } })
  await run.type("fix it")
  const pick = "demo%2Fmodel"
  expect(await run.enter()).toMatchObject({ body: { text: "fix it" }, pick })
  await run.until((frame) => !frame.includes("Ask anything"))
  await run.type("/review it")
  expect(await run.enter("command")).toMatchObject({ body: { name: "review" }, header: null, pick })
  expect(run.switched).toEqual([null, null])
  run.setup.mockInput.pressEnter()
  await run.until(() => run.switched.length === 3)
  expect(run.switched[2]).toBe(pick)
})

test("a default is not named as a pick", async () => {
  await using run = await launch()
  await run.type("fix it")
  expect(await run.enter()).toMatchObject({ pick: null })
})
