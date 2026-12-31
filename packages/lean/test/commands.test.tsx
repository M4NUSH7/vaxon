import { expect, test } from "bun:test"
import path from "node:path"
import { parse } from "jsonc-parser"
import { createAppFixture } from "../../tui/test/fixture/app"
import { LeanSettings } from "../src/settings"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"
import { LeanTui } from "../src/tui"
import { CODE, drive, launch } from "./fixture/commands/app"

const NAMES = ["route", "receipt", "memory", "observability"]
const ROUTE = "Show the chosen model and the router settings"
const RECEIPT = "Show what was checked"
const MEMORY = "Show the memory of this project"
const PAGE = "Open the page about this project"

const file = (lean: unknown) => JSON.stringify({ lean }, null, 2)
const slashes = (app: Awaited<ReturnType<typeof launch>>) => NAMES.filter((name) => app.frame().includes(`/${name}`))

const offered = async (app: Awaited<ReturnType<typeof launch>>) => {
  await app.type("/")
  await app.shows("/agents")
  const seen: string[] = []
  for (const name of NAMES) {
    await app.type(name)
    await Bun.sleep(150)
    seen.push(...slashes(app).filter((item) => app.frame().split(`/${item}`).length > 2))
    await app.clear(name.length)
  }
  await app.clear(1)
  return seen
}

test("with every switch off no command is there, and the settings group can switch one on", async () => {
  await using app = await launch()
  expect(await offered(app)).toEqual([])
  await app.command("settings", "Open settings")
  await app.shows("Appearance")
  await app.type("Activity log")
  await app.gone("Appearance")
  await app.shows("Lean", "off")
  app.right()
  await app.until(() => app.lean()?.log?.enabled === true)
})

test("without an answer of the engine there is no command and no row", async () => {
  await using app = await launch({ silent: true })
  expect(await offered(app)).toEqual([])
  expect(LeanTui.settingRows()).toEqual([])
})

test("each command is there while its own switch is on", async () => {
  await using app = await launch({
    text: file({
      log: { enabled: true },
      router: { mode: "log" },
      checks: { mode: "report" },
      memory: { enabled: true },
      decision: { chain: ["demo/model"] },
      observability: { enabled: true },
    }),
  })
  expect(await offered(app)).toEqual(NAMES)
})

test("/route shows the choice and its reason, and changes the router settings", async () => {
  await using app = await launch({
    text: `{
  // my models
  "lean": { "router": { "mode": "log" /* only watch */ } }
}`,
    status: {
      route: {
        session: "ses_a",
        model: "demo/second",
        pickedBy: "router",
        why: "cheapest above the lowest chance",
        taskKind: "fix",
        risk: "normal",
        at: 1,
      },
      spentUsd: 1.5,
    },
  })
  await app.command("route", ROUTE)
  await app.shows("demo/second", "cheapest above the lowest chance", "$1.50", "only log")
  // "auto" needs a strong model and a decision model, and says so by name.
  await app.choose("Router mode", "Route")
  await app.choose("auto", "Router mode")
  await app.tells('lean.router.strong: "auto" needs a strong model')
  await app.tells('lean.decision.chain: "auto" needs at least one decision model')
  expect(app.lean().router.mode).toBe("log")
  await app.choose("Strong model", "Route")
  await app.choose("demo/model#high", "Strong model")
  await app.until(() => app.lean().router.strong === "demo/model#high")
  await app.choose("Decision models", "Route")
  await app.choose("Add", "Decision models")
  await app.choose("demo/second", "Decision models: add")
  await app.until(() => app.lean().decision?.chain?.[0] === "demo/second")
  await app.choose("Done", "Decision models")
  await app.choose("Router mode", "Route")
  await app.choose("auto", "Router mode")
  await app.until(() => app.lean().router.mode === "auto")
  // One decision model works, and the missing second one is told.
  await app.choose("Attention", "Route")
  await app.tells("no second decision model from another provider")
  expect(app.engine.text).toContain("// my models")
  expect(app.engine.text).toContain("/* only watch */")
})

const RELEASE = "Let the router choose again in this session"
const BYHAND = {
  picked: "demo/second",
  route: {
    session: "ses_a",
    model: "demo/second",
    pickedBy: "user",
    why: "picked by hand",
    taskKind: "feature",
    risk: "normal",
    at: 1,
  },
}

/** Sends a first message, which opens its session. */
const converse = async (app: Awaited<ReturnType<typeof launch>>) => {
  await app.type("hello")
  app.enter()
  await app.until(() => app.engine.prompts.length === 1)
}

test("/route gives a pick back to the router, and offers it only while there is one", async () => {
  await using app = await launch({ text: file({ router: { mode: "fixed" } }), status: BYHAND })
  await converse(app)
  await app.command("route", ROUTE)
  await app.shows(RELEASE, "the router leaves it alone")
  await app.choose(RELEASE, "Route")
  await app.until(() => app.engine.released.length === 1)
  expect(app.engine.released).toEqual([app.engine.created!.id])
  await app.shows("Route", "until your next message")
  expect(app.frame()).not.toContain(RELEASE)
})

test("/route names the models that were left out", async () => {
  const route = { ...BYHAND.route, pickedBy: "router", leftOut: "demo/a (no score), demo/b (no price)" }
  await using app = await launch({ text: file({ router: { mode: "fixed" } }), status: { route } })
  await converse(app)
  await app.command("route", ROUTE)
  await app.shows("Left out", "demo/a (no score), demo/b (no price)")
})

test("/route names a project budget that nothing counts, and not one that the log counts", async () => {
  await using app = await launch({ text: file({ router: { mode: "fixed" } }) })
  await app.command("route", ROUTE)
  await app.shows("Budget not counted")
  await app.choose("Budget not counted", "Route")
  await app.tells("lean.budget.per_project: nothing counts what is spent")
  await using counted = await launch({ text: file({ router: { mode: "fixed" }, log: { enabled: true } }) })
  await counted.command("route", ROUTE)
  await counted.shows("Spent in this project")
  await counted.gone("Budget not counted")
})

test("/route offers no return to the router without a session", async () => {
  await using app = await launch({ text: file({ router: { mode: "fixed" } }), status: BYHAND })
  await app.command("route", ROUTE)
  await app.shows("Route", "Router mode")
  expect(app.frame()).not.toContain(RELEASE)
})

test("a pick that could not be given back is told and stays", async () => {
  await using app = await launch({ text: file({ router: { mode: "fixed" } }), status: BYHAND, keeps: true })
  await converse(app)
  await app.command("route", ROUTE)
  await app.choose(RELEASE, "Route")
  await app.tells("The pick was not given back")
  await app.shows("Route", RELEASE)
})

const MODELS = `{
  // every day
  "lean": {
    "router": {
      // no questions
      "mode": "fixed",
      "strong": "demo/model",
      "allowed": ["demo/model", "demo/second"] // cheap ones
    } /* the end */
  }
}`
const NOTES = ["// every day", "// no questions", "// cheap ones", "/* the end */"]
const BACK = "Back to the default"

test("removing the last allowed model allows every connected one, and the comments stay", async () => {
  await using app = await launch({ text: MODELS })
  await app.command("route", ROUTE)
  await app.choose("Allowed models", "Route")
  for (const [name, left] of [
    ["demo/model", ["demo/second"]],
    ["demo/second", undefined],
  ] as const) {
    await app.choose(name, "Allowed models")
    await app.choose("Remove", "Allowed models: change")
    await app.until(() => app.lean().router.allowed?.length === left?.length)
    expect(app.lean().router.allowed).toEqual(left)
  }
  expect(app.engine.text).not.toContain("allowed")
  for (const comment of NOTES) expect(app.engine.text).toContain(comment)
  await app.choose("Done", "Allowed models")
  await app.shows("Route", "all connected")
})

test("the strong and the allowed models go back to the default, which is offered only for an own value", async () => {
  await using app = await launch({ text: MODELS })
  await app.command("route", ROUTE)
  await app.choose("Allowed models", "Route")
  await app.choose(BACK, "Allowed models")
  await app.until(() => app.lean().router.allowed === undefined)
  await app.shows("Route", "all connected")
  await app.choose("Strong model", "Route")
  await app.choose(BACK, "Strong model")
  await app.until(() => app.lean().router.strong === undefined)
  expect(app.lean().router).toEqual({ mode: "fixed" })
  for (const comment of NOTES) expect(app.engine.text).toContain(comment)
  await app.shows("Route", "not set")
  await app.choose("Strong model", "Route")
  await app.shows("Strong model", "Type a name")
  expect(app.frame()).not.toContain(BACK)
})

test("a removed value that a project file still sets is told", async () => {
  await using app = await launch({ text: MODELS, project: { router: { strong: "demo/second" } } })
  await app.command("route", ROUTE)
  await app.choose("Strong model", "Route")
  await app.choose(BACK, "Strong model")
  await app.until(() => app.lean().router.strong === undefined)
  await app.tells("a project file sets a value here")
})

test("a fixed choice per kind of task is set and taken away again", async () => {
  await using app = await launch({
    text: file({ router: { mode: "fixed", fixed: { docs: "demo/second" } } }),
  })
  await app.command("route", ROUTE)
  await app.choose("Fixed choices", "Route")
  await app.choose("explore", "Fixed choices")
  await app.choose("demo/second", "explore")
  await app.until(() => app.lean().router.fixed.explore === "demo/second")
  await app.choose("docs", "Fixed choices")
  await app.choose("Remove", "docs")
  await app.until(() => app.lean().router.fixed.docs === undefined)
  expect(app.lean().router.fixed).toEqual({ explore: "demo/second" })
})

test("a refused number shows its name and what is allowed, and can be corrected", async () => {
  await using app = await launch({ text: file({ router: { mode: "log" } }) })
  await app.command("route", ROUTE)
  await app.choose("Lowest chance with a check", "Route")
  await app.shows("Lowest chance with a check", "0 to 1")
  await Bun.sleep(100)
  await app.clear(5)
  await app.type("7")
  app.enter()
  await app.tells("lean.router.min_chance.with_check: 7 is not allowed. Allowed: a number from 0 to 1")
  expect(app.lean().router.min_chance).toBeUndefined()
  await Bun.sleep(100)
  await app.clear(5)
  await app.type("0.6")
  app.enter()
  await app.until(() => app.lean().router.min_chance?.with_check === 0.6)
  await app.shows("Route", "60%")
})

test("/receipt shows what was checked, what was not and why, and edits the checks", async () => {
  await using app = await launch({
    text: file({ checks: { mode: "return", quick: ["one", "two"] } }),
    status: {
      receipt: {
        verdict: "UNPROVEN",
        checks: [
          { command: "npm test", level: "full", state: "failed", exit: 1 },
          { command: "npm run lint", level: "quick", state: "not_run", why: "the time was over" },
        ],
        weakened: ["login.test.ts"],
        why: "a check failed",
      },
    },
  })
  await app.command("receipt", RECEIPT)
  await app.shows("UNPROVEN", "a check failed", "npm test", "failed", "npm run lint", "not run", "the time was over")
  await app.shows("login.test.ts")
  await app.choose("Quick checks", "Receipt")
  await app.choose("Add", "Quick checks")
  await app.shows("Quick checks: add")
  await Bun.sleep(100)
  await app.type("echo a, b")
  app.enter()
  await app.until(() => app.lean().checks.quick.length === 3)
  expect(app.lean().checks.quick).toEqual(["one", "two", "echo a, b"])
  await app.choose("two", "Quick checks")
  await app.shows("An empty text removes it")
  await Bun.sleep(100)
  await app.clear(3)
  app.enter()
  await app.until(() => app.lean().checks.quick.length === 2)
  expect(app.lean().checks.quick).toEqual(["one", "echo a, b"])
})

test("/memory shows the number of facts and the last write, and no fact", async () => {
  await using app = await launch({
    text: file({ decision: { chain: ["demo/model"] }, log: { enabled: true }, memory: { enabled: true } }),
    status: { memory: { facts: 12, rejected: 3, lastWrite: Date.UTC(2020, 5, 15), intact: false } },
  })
  await app.command("memory", MEMORY)
  await app.shows("12", "2020", "changed outside the tool", "Memory reach", "this project")
})

test("a value that a project file overrides is saved, and the interface says so", async () => {
  await using app = await launch({
    text: file({ checks: { mode: "report" } }),
    project: { checks: { max_returns: 1 } },
  })
  await app.command("receipt", RECEIPT)
  await app.choose("Times sent back", "Receipt")
  await app.shows("Times sent back", "whole number")
  await Bun.sleep(100)
  await app.clear(3)
  await app.type("4")
  app.enter()
  await app.until(() => app.lean().checks.max_returns === 4)
  await app.tells("a project file sets another value here")
})

const THEIRS = "this project uses its own list"

test("a list keeps the user's own entries and takes none from the project", async () => {
  await using app = await launch({
    text: file({ checks: { mode: "report", quick: ["a"] } }),
    project: { checks: { quick: ["x"] } },
  })
  await app.command("receipt", RECEIPT)
  await app.choose("Quick checks", "Receipt")
  await app.shows(`Quick checks (${THEIRS})`)
  await app.choose("Add", "Quick checks")
  await app.shows("Quick checks: add")
  await Bun.sleep(100)
  await app.type("b")
  app.enter()
  await app.until(() => app.lean().checks.quick.length === 2)
  expect(app.lean().checks.quick).toEqual(["a", "b"])
})

test("a list that only the project has starts empty for the user", async () => {
  await using app = await launch({
    text: file({ router: { mode: "log" } }),
    project: { router: { allowed: ["demo/model"] } },
  })
  await app.command("route", ROUTE)
  await app.choose("Allowed models", "Route")
  await app.choose("Add", "Allowed models")
  await app.choose("demo/second", "Allowed models: add")
  await app.until(() => app.lean().router.allowed !== undefined)
  expect(app.lean().router.allowed).toEqual(["demo/second"])
})

for (const [name, mine, expected] of [
  ["the user's own values", { output: { kinds: ["test"] } }, ["test", "log"]],
  ["the built-in ones without own values", {}, ["test", "build"]],
] as const)
  test(`values switched on and off start from ${name}, not from the project's`, async () => {
    await using app = await launch({ text: file(mine), project: { output: { kinds: ["build"] } } })
    const before = app.lean().output?.kinds
    await app.command("settings", "Open settings")
    await app.choose("Output to shorten", "Appearance")
    // The end of this longer title is on a second line.
    await app.shows("Output to shorten (this project uses its own", "list)")
    await app.choose("log", "Output to shorten")
    await app.until(() => app.lean().output?.kinds !== undefined && app.lean().output.kinds.length !== before?.length)
    expect(app.lean().output.kinds).toEqual(expected)
  })

test("removing a fixed choice writes no choice of the project", async () => {
  await using app = await launch({
    text: file({ router: { mode: "fixed", fixed: { docs: "demo/second", explore: "demo/second" } } }),
    project: { router: { fixed: { fix: "demo/model" } } },
  })
  await app.command("route", ROUTE)
  await app.choose("Fixed choices", "Route")
  await app.shows(`Fixed choices (${THEIRS})`)
  await app.choose("docs", "Fixed choices")
  await app.choose("Remove", "docs")
  await app.until(() => app.lean().router.fixed.docs === undefined)
  expect(app.lean().router.fixed).toEqual({ explore: "demo/second" })
})

test("without a list of the project the title says nothing of one", async () => {
  await using app = await launch({
    text: file({ checks: { mode: "report", quick: ["a"] } }),
    project: { checks: { full: ["x"] } },
  })
  await app.command("receipt", RECEIPT)
  await app.choose("Quick checks", "Receipt")
  await app.shows("Quick checks", "Add", "Done")
  expect(app.frame()).not.toContain(THEIRS)
})

test("a refused entry in the user's own list is named in the title", async () => {
  await using app = await launch({ text: file({ checks: { quick: ["a", 7] } }) })
  await app.command("settings", "Open settings")
  await app.choose("Quick checks", "Appearance")
  await app.shows("Quick checks (a value of yours was refused)")
})

test("a project list with a good value of the user keeps the title as it was", async () => {
  await using app = await launch({
    text: file({ checks: { mode: "report", quick: ["a"] } }),
    project: { checks: { quick: ["x"] } },
  })
  await app.command("receipt", RECEIPT)
  await app.choose("Quick checks", "Receipt")
  await app.shows(`Quick checks (${THEIRS})`)
})

test("a list does not open when the engine does not say what the user's own entries are", async () => {
  const limit = { value: Infinity }
  const text = file({ checks: { mode: "report", quick: ["a"] } })
  await using app = await launch({ text, answers: () => limit.value })
  await app.command("receipt", RECEIPT)
  await app.shows("Receipt")
  limit.value = 0
  await app.choose("Quick checks", "Receipt")
  await app.tells("The list was not opened")
  expect(app.frame()).not.toContain("Done")
  expect(app.engine.text).toBe(text)
})

test("the group in /settings has a row for every setting that has a choice", async () => {
  await using app = await launch()
  // Records are one row each, also while they are empty.
  const RECORDS = ["router.fixed", "ask.per_source"]
  const paths = (value: unknown, path: readonly string[] = []): string[] =>
    typeof value === "object" && value !== null && !Array.isArray(value) && !RECORDS.includes(path.join("."))
      ? Object.entries(value).flatMap(([key, inner]) => paths(inner, [...path, key]))
      : [path.join(".")]
  // The last answer of the chain has one value only; these two are missing in the defaults.
  const expected = [...paths(LeanSettings.DEFAULTS), "router.strong", "router.allowed"].filter(
    (item) => item !== "decision.last",
  )
  expect(
    LeanTui.settingRows()
      .map((row) => row.path.join("."))
      .toSorted(),
  ).toEqual(expected.toSorted())
  // A list is changed in its own dialog, and leads back to /settings.
  await app.command("settings", "Open settings")
  await app.choose("Variables kept", "Appearance")
  await app.choose("Add", "Variables kept")
  await app.shows("Variables kept: add")
  await Bun.sleep(100)
  await app.type("EDITOR")
  app.enter()
  await app.until(() => app.lean()?.keep_env?.[0] === "EDITOR")
  await app.choose("Done", "Variables kept")
  await app.shows("Appearance")
})

/** Opens a row of /settings that takes a typed value, and types this one. */
const enter = async (app: Awaited<ReturnType<typeof launch>>, title: string, value: string) => {
  await app.command("settings", "Open settings")
  await app.choose(title, "Appearance")
  await app.shows(title, "Allowed:")
  await Bun.sleep(100)
  await app.clear(5)
  await app.type(value)
  app.enter()
}

for (const [title, typed, expected] of [
  ["Ask tool", undefined, { ask: { enabled: true } }],
  ["Memory hint", undefined, { ask: { memory_hint: false } }],
  ["Lowest chance to search a source", "0.6", { ask: { source_min: 0.6 } }],
  ["Lowest chance of a sure answer", "0.9", { ask: { sure: 0.9 } }],
  ["Lowest chance of a possible answer", "0.4", { ask: { unsure: 0.4 } }],
  ["Lowest chance for the hint", "0.65", { ask: { hint: 0.65 } }],
  ["Blocks weighed", "250", { ask: { max_blocks: 250 } }],
  ["Lowest chance that a fact applies", "0.7", { memory: { applies_min: 0.7 } }],
  ["Chances too close to decide", "0.1", { memory: { conflict_within: 0.1 } }],
] as const)
  test(`the row "${title}" writes its own setting and no other`, async () => {
    await using app = await launch()
    if (typed === undefined) {
      await app.command("settings", "Open settings")
      await app.choose(title, "Appearance")
    } else await enter(app, title, typed)
    await app.until(() => app.lean() !== undefined)
    expect(app.lean()).toEqual(expected)
  })

test("a limit for a possible answer above the one for a sure answer changes nothing and shows the reason", async () => {
  const text = file({ ask: { sure: 0.7 } })
  await using app = await launch({ text })
  await enter(app, "Lowest chance of a possible answer", "0.75")
  await app.tells("lean.ask.unsure: 0.75 is above lean.ask.sure, which is 0.7. Allowed: at most as high as sure")
  expect(app.engine.text).toBe(text)
  expect(LeanTui.settingValue(["ask", "unsure"])).toBe(0.5)
})

test("the limits of single sources are shown, and the row says where they are changed", async () => {
  const text = file({ ask: { per_source: { log: { sure: 0.85 }, docs: { unsure: 0.4 } } } })
  await using app = await launch({ text })
  await app.command("settings", "Open settings")
  await app.shows("Appearance")
  await app.type("Limits of single sources")
  await app.gone("Appearance")
  await app.shows("Limits of single sources", "2")
  app.enter()
  await app.tells("log: sure 85%")
  await app.tells("docs: unsure 40%")
  await app.tells("Changed in the settings file, at lean.ask.per_source")
  expect(app.engine.text).toBe(text)
})

test("/memory shows and changes the limits of the memory and the hint", async () => {
  await using app = await launch({
    text: file({
      log: { enabled: true },
      memory: { enabled: true, applies_min: 0.55, conflict_within: 0.12 },
      decision: { chain: ["demo/model"] },
      ask: { hint: 0.72 },
    }),
  })
  await app.command("memory", MEMORY)
  await app.shows("Memory reach")
  for (const [title, value] of [
    ["Lowest chance that a fact applies", "55%"],
    ["Chances too close to decide", "12%"],
    ["Memory hint", "on"],
    ["Lowest chance for the hint", "72%"],
  ] as const) {
    await app.type(title)
    await app.until(() => new RegExp(`${title} +${value}`).test(app.frame()))
    await app.clear(title.length)
  }
  await app.choose("Lowest chance for the hint", "Memory")
  await app.shows("Lowest chance for the hint", "0 to 1")
  await Bun.sleep(100)
  await app.clear(5)
  await app.type("0.8")
  app.enter()
  await app.until(() => app.lean().ask.hint === 0.8)
  await app.shows("Memory", "80%")
})

const page = file({ observability: { enabled: true } })

test("/observability opens the page of this computer with a one-time code that is shown and logged nowhere", async () => {
  const logged: string[] = []
  const stock = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug }
  for (const name of Object.keys(stock) as (keyof typeof stock)[])
    console[name] = (...args: unknown[]) => void logged.push(Bun.inspect(args))
  try {
    await using app = await launch({ text: page })
    await app.command("observability", PAGE)
    await app.shows("The page is open in your browser")
    expect(app.engine.opened).toEqual([`http://127.0.0.1:4096/observability#pair=${CODE}`])
    expect(app.frame()).not.toContain(CODE)
  } finally {
    Object.assign(console, stock)
  }
  expect(logged.join("\n")).not.toContain(CODE)
})

test("a browser that does not open shows the address without the code", async () => {
  await using app = await launch({
    text: page,
    open: (url) => Promise.reject(new Error(`cannot open ${url}`)),
  })
  await app.command("observability", PAGE)
  await app.shows("The browser could not be opened", "http://127.0.0.1:4096/observability")
  expect(app.frame()).not.toContain(CODE)
  expect(app.frame()).not.toContain("pair=")
})

for (const [name, info] of [
  ["without an address on this computer", { urls: ["http://192.0.2.1:4096"] }],
  ["on another computer", { hostname: "other.invalid" }],
] as const)
  test(`an engine ${name} gets no code and opens nothing`, async () => {
    await using app = await launch({ text: page, info })
    await app.command("observability", PAGE)
    await app.shows("only on the computer")
    expect(app.engine.paired).toBe(0)
    expect(app.engine.opened).toEqual([])
  })

test("/effort sends its level as a pick, which the router leaves alone", async () => {
  await using app = await launch({ text: file({ router: { mode: "fixed" } }) })
  await app.command("effort", "Switch model variant")
  await app.shows("Select variant")
  await app.choose("high", "Select variant")
  await app.gone("Select variant")
  await app.type("hello")
  app.enter()
  await app.until(() => app.engine.prompts.length === 1)
  expect(app.engine.prompts).toEqual([encodeURIComponent("demo/model#high")])
})

test("the real engine tells the user's own section apart from the project's", async () => {
  const tool = await TestTool.start({
    settings: { lean: { checks: { quick: ["a"] } } },
    files: { "vaxon.jsonc": file({ checks: { quick: ["x"], full: ["y"] } }) },
  })
  try {
    const ask = async () =>
      (
        await tool.api("POST", `/api/rpc/vaxon.lean/settings?location[directory]=${encodeURIComponent(tool.project)}`, {
          input: {},
        })
      ).output
    const end = Date.now() + 20_000
    let answer = await ask().catch(() => undefined)
    while (!answer && Date.now() < end) {
      await Bun.sleep(100)
      answer = await ask().catch(() => undefined)
    }
    expect(answer.settings.checks).toMatchObject({ quick: ["x"], full: ["y"] })
    // The test tool itself switches the question about project settings off, as a user's source.
    expect(answer.own).toEqual({ checks: { quick: ["a"] }, trust: { enabled: false } })
  } finally {
    await tool.stop()
  }
})

/** Options of an interface that talks to a real engine. */
const connected = (tool: TestTool.Tool, folder = tool.project): Parameters<typeof createAppFixture>[0] => ({
  config: { animations: false },
  height: 50,
  width: 120,
  fetch: async (url, request) => {
    const target = new URL(url.pathname + url.search, tool.url)
    if (target.searchParams.has("location[directory]")) target.searchParams.set("location[directory]", folder)
    const headers = new Headers(request.headers)
    headers.set("authorization", `Basic ${btoa(`vaxon:${tool.password}`)}`)
    headers.set("accept-encoding", "identity")
    const body = request.method === "GET" ? undefined : await request.arrayBuffer()
    return fetch(target, { method: request.method, headers, body, signal: request.signal })
  },
})

test("the real engine writes a changed row, keeps the comments and refuses by name", async () => {
  const provider = FakeProvider.start(() => ({ text: "done" }))
  const tool = await TestTool.start({
    userFiles: {
      "vaxon.jsonc": `{
  // the model of every day
  "model": "test/default",
  "providers": ${JSON.stringify({ test: provider.settings(["default"]) })},
  "lean": {
    "decision": { "chain": ["test/default"] }, // asked first
    "checks": { "mode": "report" /* no returns */ }
  }
}`,
    },
  })
  const written = () => Bun.file(path.join(tool.home, ".config/vaxon/vaxon.jsonc")).text()
  try {
    await using setup = await createAppFixture(connected(tool))
    const app = drive(setup)
    await setup.ready
    await app.until(() => LeanTui.settingValue(["checks", "mode"]) === "report")
    await app.command("receipt", RECEIPT)
    await app.shows("Nothing was checked yet")
    await app.choose("Times sent back", "Receipt")
    await app.shows("whole number")
    await Bun.sleep(100)
    await app.clear(3)
    await app.type("-1")
    app.enter()
    await app.tells("lean.checks.max_returns: -1 is not allowed. Allowed: a whole number, 0 or more")
    await Bun.sleep(100)
    await app.clear(3)
    await app.type("3")
    app.enter()
    await app.until(() => LeanTui.settingValue(["checks", "max_returns"]) === 3)
    const text = await written()
    expect(parse(text).lean.checks).toEqual({ mode: "report", max_returns: 3 })
    for (const comment of ["// the model of every day", "// asked first", "/* no returns */"])
      expect(text).toContain(comment)
  } finally {
    await tool.stop()
    await provider.stop()
  }
})

test("the real engine removes a value, keeps the comments and refuses what another value needs", async () => {
  const tool = await TestTool.start({
    userFiles: {
      "vaxon.jsonc": `{
  // every day
  "lean": {
    "router": {
      // asks first
      "mode": "auto",
      "strong": "test/strong",
      "allowed": ["test/default"] // cheap ones
    }, /* the end */
    "decision": { "chain": ["test/default"] }
  }
}`,
    },
  })
  const written = () => Bun.file(path.join(tool.home, ".config/vaxon/vaxon.jsonc")).text()
  const at = `location[directory]=${encodeURIComponent(tool.project)}`
  const rpc = async (method: string, input: unknown) =>
    (await tool.api("POST", `/api/rpc/vaxon.lean/${method}?${at}`, { input })).output
  const remove = (...path: string[]) => rpc("set", { target: "user", path })
  try {
    const end = Date.now() + 20_000
    while (!(await rpc("settings", {}).catch(() => undefined)) && Date.now() < end) await Bun.sleep(100)
    expect(await remove("router", "allowed")).toEqual({ problems: [] })
    const text = await written()
    expect(parse(text).lean.router).toEqual({ mode: "auto", strong: "test/strong" })
    for (const comment of ["// every day", "// asks first", "// cheap ones", "/* the end */"])
      expect(text).toContain(comment)
    expect((await rpc("settings", {})).settings.router.allowed).toBeUndefined()
    // Nothing is there to remove any more, in a section that is there and in one that is not.
    expect(await remove("router", "allowed")).toEqual({ problems: [] })
    expect(await remove("checks", "mode")).toEqual({ problems: [] })
    const { problems } = await remove("router", "strong")
    expect(problems.join()).toContain('lean.router.strong: "auto" needs a strong model')
    expect(await written()).toBe(text)
  } finally {
    await tool.stop()
  }
})

test("the real engine removes a value above one that is already wrong", async () => {
  const tool = await TestTool.start({
    userFiles: { "vaxon.jsonc": '{ "lean": { "checks": { "quick": ["true"], "mode": "never-heard" } } }' },
  })
  const location = `location[directory]=${encodeURIComponent(tool.project)}`
  const rpc = async (method: string, input: unknown) =>
    (await tool.api("POST", `/api/rpc/vaxon.lean/${method}?${location}`, { input })).output
  try {
    const end = Date.now() + 20_000
    while (!(await rpc("settings", {}).catch(() => undefined)) && Date.now() < end) await Bun.sleep(100)
    expect((await rpc("settings", {})).problems.join()).toContain("lean.checks.mode")
    expect(await rpc("set", { target: "user", path: ["checks", "quick"] })).toEqual({ problems: [] })
    const text = await Bun.file(path.join(tool.home, ".config/vaxon/vaxon.jsonc")).text()
    expect(parse(text).lean.checks).toEqual({ mode: "never-heard" })
  } finally {
    await tool.stop()
  }
})

test("a refused value of a project's file is not named as a value of the user", async () => {
  const provider = FakeProvider.start(() => ({ text: "done" }))
  const tool = await TestTool.start({
    userFiles: {
      "vaxon.jsonc": `{
  "model": "test/default",
  "providers": ${JSON.stringify({ test: provider.settings(["default"]) })},
  "lean": { "checks": { "mode": "report", "quick": ["a"] } }
}`,
    },
    files: {
      "vaxon.json": JSON.stringify({ lean: { checks: { quick: ["x"] } } }),
      "vaxon.jsonc": JSON.stringify({ lean: { checks: { quick: ["y", 7] } } }),
    },
  })
  try {
    await using setup = await createAppFixture(connected(tool))
    const app = drive(setup)
    await setup.ready
    await app.until(() => LeanTui.settingValue(["checks", "mode"]) === "report")
    await app.command("receipt", RECEIPT)
    await app.choose("Quick checks", "Receipt")
    await app.shows(`Quick checks (${THEIRS})`)
    expect(app.frame()).not.toContain("a value of yours was refused")
  } finally {
    await tool.stop()
    await provider.stop()
  }
})

test("a refused value of the project's file is not the user's when the interface is open in a folder below it", async () => {
  const provider = FakeProvider.start(() => ({ text: "done" }))
  const tool = await TestTool.start({
    userFiles: {
      "vaxon.jsonc": `{
  "model": "test/default",
  "providers": ${JSON.stringify({ test: provider.settings(["default"]) })},
  "lean": { "checks": { "mode": "report", "quick": ["a"] } }
}`,
    },
    files: {
      "vaxon.json": JSON.stringify({ lean: { checks: { quick: ["x"] } } }),
      "vaxon.jsonc": JSON.stringify({ lean: { checks: { quick: ["y", 7] } } }),
      "below/readme.md": "one folder down",
    },
  })
  try {
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: tool.project }).success).toBe(true)
    await using setup = await createAppFixture(connected(tool, path.join(tool.project, "below")))
    const app = drive(setup)
    await setup.ready
    await app.until(() => LeanTui.settingValue(["checks", "mode"]) === "report")
    await app.command("receipt", RECEIPT)
    await app.choose("Quick checks", "Receipt")
    await app.shows(`Quick checks (${THEIRS})`)
    expect(app.frame()).not.toContain("a value of yours was refused")
  } finally {
    await tool.stop()
    await provider.stop()
  }
})

test("in the real interface a pick that was given back stays so, although each message repeats it", async () => {
  const provider = FakeProvider.start(() => ({ text: "done" }))
  const tool = await TestTool.start({
    settings: {
      model: "test/default",
      providers: { test: provider.settings(["default", "picked", "routed"], ["test-decision"]) },
      lean: { router: { mode: "fixed" } },
    },
    preload: path.join(import.meta.dir, "fixture/router.ts"),
  })
  const models = () => provider.requests.filter((item) => item.kind === "work").map((item) => item.body.model)
  try {
    await using setup = await createAppFixture(connected(tool))
    const app = drive(setup)
    await setup.ready
    await app.until(() => LeanTui.settingValue(["router", "mode"]) === "fixed")
    const say = async (text: string, count: number) => {
      await app.type(text)
      app.enter()
      await app.until(() => models().length === count)
    }
    const pick = async () => {
      await app.command("models", "Switch model")
      await app.choose("picked", "Select model")
      await app.choose("Default", "Select variant")
      await app.gone("Select variant")
    }
    await pick()
    await say("one", 1)
    await app.command("route", ROUTE)
    await app.choose(RELEASE, "Route")
    // The panel closes for a moment and comes back with what is known now.
    await app.shows("Router mode", "the router chooses again")
    expect(app.frame()).not.toContain(RELEASE)
    app.escape()
    await app.gone("Router mode")
    await say("two", 2)
    expect(models()).toEqual(["picked", "routed"])
    await pick()
    await say("three", 3)
    expect(models()).toEqual(["picked", "routed", "picked"])
  } finally {
    await tool.stop()
    await provider.stop()
  }
})
