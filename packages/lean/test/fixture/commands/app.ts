import os from "node:os"
import { parse } from "jsonc-parser"
import "../../../../tui/test/preload"
import { builtins } from "../../../../tui/src/plugin/builtins"
import { createAppFixture } from "../../../../tui/test/fixture/app"
import { json } from "../../../../tui/test/fixture/tui-client"
import { LeanCommands } from "../../../src/commands"
import { LeanSettings, type Source } from "../../../src/settings"
import { LeanTui } from "../../../src/tui"

type Body = Record<string, any>

export const CODE = "one-time-code"

const location = {
  directory: "/tmp/vaxon/packages/tui",
  project: { id: "project", directory: "/tmp/vaxon", canonical: "/tmp/vaxon" },
}

export interface Options {
  /** Text of the user's settings file. */
  readonly text?: string
  /** The lean section of a project file. */
  readonly project?: unknown
  readonly status?: Body
  readonly info?: Body
  /** What the browser does with a link. */
  readonly open?: (url: string) => Promise<unknown>
  /** The engine does not answer the question for the settings. */
  readonly silent?: boolean
  /** How many questions for the settings are answered; the later ones fail. */
  readonly answers?: () => number
  /** The engine does not give a pick back. */
  readonly keeps?: boolean
}

/** The real interface with an engine that keeps one settings file and answers like the real one. */
export async function launch(options: Options = {}) {
  const engine = {
    text: options.text ?? "{}",
    asked: 0,
    paired: 0,
    created: undefined as Body | undefined,
    prompts: [] as (string | null)[],
    opened: [] as string[],
    /** Sessions whose pick was given back. */
    released: [] as string[],
  }
  const sources = (): Source[] => [
    { scope: "user", path: "vaxon.jsonc", value: parse(engine.text).lean },
    ...(options.project ? [{ scope: "project" as const, path: "project/vaxon.jsonc", value: options.project }] : []),
  ]
  const status: Body = {
    route: null,
    receipt: null,
    memory: { facts: 0, rejected: 0, intact: true },
    spentUsd: 0,
    ...options.status,
  }
  const session = () => ({
    ...engine.created,
    location: { directory: location.directory },
    projectID: "project",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  })
  const place = builtins.findIndex((plugin) => plugin.id === "vaxon.lean")
  const stock = builtins.splice(
    place,
    1,
    LeanTui.plugin(
      LeanCommands.make(async (url) => {
        engine.opened.push(url)
        await options.open?.(url)
      }),
    ),
  )
  const setup = await createAppFixture({
    config: { animations: false },
    height: 50,
    width: 120,
    fetch: async (url, request) => {
      const at = url.pathname
      if (at === "/api/rpc/vaxon.lean/settings") {
        engine.asked++
        if (options.silent || engine.asked > (options.answers?.() ?? Infinity)) return json({}, { status: 500 })
        return json({ output: { ...LeanSettings.resolve(sources()), own: parse(engine.text).lean ?? {} } })
      }
      if (at === "/api/rpc/vaxon.lean/status") return json({ output: status })
      if (at === "/api/rpc/vaxon.lean/release") {
        if (options.keeps) return json({}, { status: 500 })
        engine.released.push(((await request.json()) as Body).input.sessionID)
        delete status.picked
        return json({ output: {} })
      }
      if (at === "/api/rpc/vaxon.lean/set") {
        const { path, value } = ((await request.json()) as Body).input
        const problems = value === undefined ? [] : LeanSettings.check(sources(), "user", path, value)
        if (!problems.length) engine.text = LeanSettings.edit(engine.text, path, value)
        return json({ output: { problems } })
      }
      if (at === "/api/info")
        return json({
          version: "0",
          pid: 1,
          hostname: os.hostname(),
          urls: ["http://192.0.2.1:4096", "http://127.0.0.1:4096"],
          paths: { tmp: "/tmp" },
          ...options.info,
        })
      if (at === "/api/pair") {
        engine.paired++
        return json({ code: CODE, expires_in: 300 })
      }
      if (at === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (at === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (at === "/api/model")
        return json({
          location,
          data: [
            { id: "model", providerID: "demo", name: "Demo Model", enabled: true, variants: [{ id: "high" }] },
            { id: "second", providerID: "demo", name: "Second Model", enabled: true, variants: [] },
          ],
        })
      if (at === "/api/session" && request.method === "POST") {
        engine.created = (await request.json()) as Body
        return json({ data: session() })
      }
      if (/^\/api\/session\/[^/]+\/prompt$/.test(at)) {
        engine.prompts.push(request.headers.get("x-vaxon-picked-model"))
        return json({ data: {} })
      }
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(at)) return new Response(null, { status: 204 })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(at)) return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+$/.test(at)) return json({ data: session() })
      return undefined
    },
  })
  const app = drive(setup)
  await setup.ready
  await app.shows("Demo Model")
  await app.until(() => engine.asked > 0 && (options.silent || LeanTui.settingValue(["log", "enabled"]) !== undefined))
  return {
    ...app,
    engine,
    lean: () => parse(engine.text).lean,
    [Symbol.asyncDispose]: async () => {
      builtins.splice(place, 1, ...stock)
      await setup[Symbol.asyncDispose]()
    },
  }
}

/** Keys and frames of a running interface, waiting for each step to be seen. */
export function drive(setup: Awaited<ReturnType<typeof createAppFixture>>) {
  const frame = () => setup.captureCharFrame()
  const until = async (done: () => boolean) => {
    const end = Date.now() + 8_000
    while (!done()) {
      if (Date.now() > end) throw new Error(`Not seen in time:\n${frame().replace(/^\s*\n/gm, "")}`)
      await Bun.sleep(20)
    }
  }
  const shows = (...texts: string[]) => until(() => texts.every((text) => frame().includes(text)))
  const type = (text: string) => setup.mockInput.typeText(text)
  return {
    setup,
    frame,
    until,
    shows,
    /** The same for a message that is broken into lines, such as a toast with its closing "x". */
    tells: (text: string) =>
      until(() =>
        frame()
          .replace(/ x +┃/g, " ")
          .replace(/[┃\s]+/g, " ")
          .includes(text),
      ),
    gone: (text: string) => until(() => !frame().includes(text)),
    type,
    enter: () => setup.mockInput.pressEnter(),
    right: () => setup.mockInput.pressArrow("right"),
    escape: () => setup.mockInput.pressEscape(),
    clear: async (length: number) => {
      for (let count = 0; count < length; count++) setup.mockInput.pressBackspace()
      await Bun.sleep(50)
    },
    /** Runs a slash command; `seen` is its line in the list below the prompt. */
    command: async (name: string, seen: string) => {
      await type(`/${name}`)
      await shows(seen)
      setup.mockInput.pressEnter()
    },
    /** Types into the search of an open list until only this row is left, and chooses it. */
    choose: async (title: string, dialog: string) => {
      await shows(dialog)
      // The search takes the keys a moment after the list is there.
      await Bun.sleep(100)
      await type(title)
      await Bun.sleep(100)
      await shows(title)
      setup.mockInput.pressEnter()
    },
  }
}
