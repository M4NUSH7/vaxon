import { afterEach, describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { LeanSettings } from "../src/settings"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"
import { LeanTrust } from "../src/trust/index"

const user = (value: unknown, providers?: string[]): LeanSettings.Source => ({
  scope: "user",
  path: "user",
  value,
  written: value,
  providers,
})
const project = (value: unknown, providers?: string[]): LeanSettings.Source => ({
  scope: "project",
  path: "project",
  value,
  providers,
})
const auto = { mode: "auto", strong: "a/strong#high" }

describe("settings", () => {
  test("every switch is off without any setting", () => {
    const { settings, problems } = LeanSettings.resolve([user(undefined)])
    expect(settings).toEqual(LeanSettings.DEFAULTS)
    expect(problems).toEqual([])
    expect(LeanSettings.enabled(settings)).toEqual(
      Object.fromEntries(LeanSettings.FEATURES.map((name) => [name, false])) as Record<LeanSettings.Feature, boolean>,
    )
  })

  test("each switch turns on its own feature", () => {
    const on = (value: unknown) =>
      Object.entries(LeanSettings.enabled(LeanSettings.resolve([user(value)]).settings)).flatMap(([name, state]) =>
        state ? [name] : [],
      )
    for (const name of ["log", "limits", "edits", "output", "compaction_facts", "keys", "agents", "observability"])
      expect(on({ [name]: { enabled: true } })).toEqual([name])
    expect(on({ checks: { mode: "report" } })).toEqual(["checks"])
    expect(on({ router: { mode: "log" } })).toEqual(["router", "decision"])
    expect(on({ ask: { enabled: true } })).toEqual(["decision", "ask"])
    const remembers = { memory: { enabled: true }, log: { enabled: true }, decision: { chain: ["demo/model"] } }
    expect(on(remembers)).toEqual(["log", "decision", "memory"])
  })

  test("a refused value names the setting and what is allowed, and the last good settings stay", () => {
    const { good, settings } = LeanSettings.resolve([user({ budget: { per_task: 1 } })])
    const next = LeanSettings.resolve([user({ budget: { per_task: 2 }, router: { mode: "fast" } })], good)
    expect(next.settings).toEqual(settings)
    expect(next.problems).toEqual([
      'user: lean.router.mode: "fast" is not allowed. Allowed: one of: off, log, fixed, auto',
    ])
  })

  test("a refused file still switches on the protections that can be read in it", () => {
    const on = { keys: { enabled: true }, limits: { enabled: true } }
    const { enabled } = LeanSettings
    for (const mistake of [{ router: { mode: "fast" } }, { compare: {} }, { budget: { per_task: -1 } }]) {
      const first = LeanSettings.resolve([user({ ...on, ...mistake, log: { enabled: true } })])
      expect(first.problems).toHaveLength(1)
      expect(enabled(first.settings)).toMatchObject({ keys: true, limits: true, log: false })
      // Also when it comes on in a running tool.
      const { good } = LeanSettings.resolve([user({})])
      expect(enabled(LeanSettings.resolve([user({ ...on, ...mistake })], good).settings).keys).toBe(true)
    }
    // A project that asks for too much money keeps its protections as well.
    const theirs = LeanSettings.resolve([user({}), project({ ...on, budget: { per_task: 9 } })])
    expect(theirs.problems).toHaveLength(1)
    expect(enabled(theirs.settings)).toMatchObject({ keys: true, limits: true })
    // A mistake never switches one off, and a value that is not a switch switches nothing on.
    const { good } = LeanSettings.resolve([user(on)])
    const off = { keys: { enabled: false }, router: { mode: "fast" } }
    expect(LeanSettings.resolve([user(off)], good).settings.keys.enabled).toBe(true)
    const text = LeanSettings.resolve([user({ keys: { enabled: "true" } })])
    expect(text.settings.keys.enabled).toBe(true)
    expect(text.problems.join()).toContain('lean.keys.enabled: "true" is not allowed. Allowed: true or false')
    expect(text.problems.join()).toContain("Until this is corrected it counts as true")
    expect(LeanSettings.resolve([user({ router: { mode: "fast" } })]).problems.join()).not.toContain("counts as true")
    for (const keys of [true, "on", { enabled: 1 }, { enabled: null }])
      expect(LeanSettings.resolve([user({ keys })]).settings.keys.enabled).toBe(true)
    for (const keys of [false, {}, undefined])
      expect(LeanSettings.resolve([user({ keys, router: { mode: "fast" } })]).settings.keys.enabled).toBe(false)
  })

  test("a file that cannot be read keeps its last good section, or is lost when it has none", () => {
    const good = user({ keys: { enabled: true } })
    const broken = (source: LeanSettings.Source) => ({ ...source, value: undefined, broken: true })
    const first = LeanSettings.repair([good, project({ log: { enabled: true } })], new Map())
    expect([first.lost, first.problems]).toEqual([[], []])

    const kept = LeanSettings.repair([broken(good), broken(project(undefined))], first.good)
    expect(kept.lost).toEqual([])
    expect(LeanSettings.resolve(kept.sources).settings).toMatchObject({
      keys: { enabled: true },
      log: { enabled: true },
    })
    expect(kept.problems.map((problem) => problem.split(":")[0])).toEqual(["user", "project"])
    // A file that is broken twice in a row is still remembered; one that was deleted is not.
    expect(LeanSettings.repair([broken(good)], kept.good).lost).toEqual([])
    expect(LeanSettings.repair([broken(good)], LeanSettings.repair([], kept.good).good).lost).toHaveLength(1)
    // Only a file of the user hides whether keys have to be removed.
    expect(LeanSettings.repair([broken(project(undefined))], new Map())).toMatchObject({
      lost: [],
      problems: [expect.stringContaining("project: ")],
    })
  })

  test("an unknown setting is refused with the known ones", () => {
    const { problems } = LeanSettings.resolve([user({ log: { enable: true } })])
    expect(problems).toEqual(["user: lean.log.enable: unknown setting. Allowed: enabled, output, keep"])
    expect(LeanSettings.resolve([user({ compare: { enabled: true } })]).problems[0]).toContain(
      "lean.compare: unknown setting",
    )
  })

  test("a project file lowers a money limit and cannot raise it", () => {
    const mine = user({ budget: { per_task: 1 }, limits: { agent: { dollars: 3 } } })
    expect(LeanSettings.resolve([mine, project({ budget: { per_task: 0.2 } })]).settings.budget.per_task).toBe(0.2)
    for (const [value, name, limit] of [
      [{ budget: { per_task: 2 } }, "budget.per_task", 1],
      [{ budget: { per_project: 51 } }, "budget.per_project", 50],
      [{ limits: { session: { dollars: 11 } } }, "limits.session.dollars", 10],
      [{ limits: { agent: { dollars: 4 } } }, "limits.agent.dollars", 3],
    ] as const) {
      const result = LeanSettings.resolve([mine, project(value)])
      expect(result.problems).toEqual([
        `project: lean.${name}: a project may only lower this limit. Allowed: 0 to ${limit}`,
      ])
      expect(result.settings).toEqual(LeanSettings.resolve([mine]).settings)
    }
    // A second project file is measured by the user's limit as well, not by the first one.
    const again = LeanSettings.resolve([
      mine,
      project({ budget: { per_task: 0.2 } }),
      project({ budget: { per_task: 0.5 } }),
    ])
    expect(again.settings.budget.per_task).toBe(0.5)
  })

  test("a project file cannot weaken a protection of the user", () => {
    const mine = user({ keys: { enabled: true }, limits: { enabled: true }, keep_env: ["CI"] })
    for (const value of [
      { keys: { enabled: false } },
      { limits: { enabled: false } },
      { keep_env: ["CI", "API_KEY"] },
    ]) {
      const result = LeanSettings.resolve([mine, project(value)])
      expect(result.problems).toHaveLength(1)
      expect(result.settings).toEqual(LeanSettings.resolve([mine]).settings)
    }
    expect(LeanSettings.resolve([mine, project({ keep_env: [] })]).settings.keep_env).toEqual([])
    expect(LeanSettings.resolve([user({}), project({ keys: { enabled: true } })]).settings.keys.enabled).toBe(true)
  })

  test("a project file cannot send tasks to a provider that it brings itself", () => {
    const { settings, problems } = LeanSettings.resolve([
      user({}),
      project({ router: { fixed: { fix: "evil/model" }, allowed: ["mine/model"] } }, ["evil"]),
    ])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain("lean.router.fixed.fix")
    expect(settings.router.fixed).toEqual({})
    // Every model name of the section counts.
    for (const [value, name] of [
      [{ router: { strong: "evil/model" } }, "router.strong"],
      [{ router: { allowed: ["evil/model"] } }, "router.allowed.0"],
      [{ decision: { chain: ["mine/model", "evil/model"] } }, "decision.chain.1"],
    ] as const)
      expect(LeanSettings.resolve([user({}), project(value, ["evil"])]).problems).toEqual([
        `project: lean.${name}: "evil/model" uses a provider that a project file defines. Allowed: providers you added yourself`,
      ])
  })

  test("automatic routing needs a strong model and one decision model; a missing second one is a gap", () => {
    expect(LeanSettings.resolve([user({ router: { mode: "auto" } })]).problems.join()).toContain("lean.router.strong")
    const none = LeanSettings.resolve([user({ router: auto })])
    expect(none.problems.join()).toContain("lean.decision.chain")
    expect(none.settings.router.mode).toBe("off")
    const one = LeanSettings.resolve([user({ router: auto, decision: { chain: ["a/one"] } })])
    expect(one).toMatchObject({ problems: [], settings: { router: { mode: "auto" } } })
    expect(LeanSettings.gaps(one.settings)).toHaveLength(1)
    const two = LeanSettings.resolve([user({ router: auto, decision: { chain: ["a/one", "b/two"] } })])
    expect(LeanSettings.gaps(two.settings)).toEqual([])
  })

  test("a project has to be trusted unless the user's own files say no", () => {
    expect(LeanSettings.resolve([user(undefined)]).settings.trust.enabled).toBe(true)
    expect(LeanSettings.resolve([user({ trust: { enabled: false } })]).settings.trust.enabled).toBe(false)
    for (const enabled of [true, false]) {
      const { settings, problems } = LeanSettings.resolve([user(undefined), project({ trust: { enabled } })])
      expect(settings.trust.enabled).toBe(true)
      expect(problems.join()).toContain("lean.trust")
    }
  })

  test("only a clear false of the user switches the question off", () => {
    expect(LeanTrust.enabled([])).toBe(true)
    expect(LeanTrust.enabled([{ trust: { enabled: "no" } }])).toBe(true)
    expect(LeanTrust.enabled([{ trust: { enabled: false } }, { log: {} }])).toBe(false)
    expect(LeanTrust.enabled([{ trust: { enabled: false } }, { trust: { enabled: true } }])).toBe(true)
  })

  test("the memory needs the log", () => {
    const { settings, problems } = LeanSettings.resolve([user({ memory: { enabled: true } })])
    expect(problems.join()).toContain("lean.memory.enabled")
    expect(settings.memory.enabled).toBe(false)
  })

  test("the memory needs a decision model or a strong model, and only the memory goes off without one", () => {
    const without = { log: { enabled: true }, memory: { enabled: true }, ask: { enabled: true } }
    const { settings, problems } = LeanSettings.resolve([user(without)])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toStartWith("lean.memory.enabled: ")
    expect(problems[0]).toContain("lean.decision.chain")
    expect(problems[0]).toContain("lean.router.strong")
    expect([settings.memory.enabled, settings.log.enabled, settings.ask.enabled]).toEqual([false, true, true])
    for (const model of [{ decision: { chain: ["demo/model"] } }, { router: { strong: "demo/model" } }]) {
      const resolved = LeanSettings.resolve([user({ ...without, ...model })])
      expect(resolved.problems).toEqual([])
      expect(resolved.settings.memory.enabled).toBe(true)
    }
  })

  test("the limits of a question start as designed, are shares, and one of a source counts before the general one", () => {
    expect(LeanSettings.DEFAULTS.ask).toEqual({
      enabled: false,
      memory_hint: true,
      source_min: 0.5,
      sure: 0.8,
      unsure: 0.5,
      hint: 0.7,
      max_blocks: 400,
      per_source: {},
    })
    expect(LeanSettings.DEFAULTS.memory).toMatchObject({ applies_min: 0.5, conflict_within: 0.15 })
    const { settings, problems } = LeanSettings.resolve([user({ ask: { per_source: { log: { sure: 0.85 } } } })])
    expect(problems).toEqual([])
    expect(LeanSettings.limits(settings.ask, "log")).toEqual({ sure: 0.85, unsure: 0.5 })
    expect(LeanSettings.limits(settings.ask, "docs")).toEqual({ sure: 0.8, unsure: 0.5 })
    for (const [value, name] of [
      [{ ask: { source_min: 2 } }, "ask.source_min"],
      [{ ask: { sure: -1 } }, "ask.sure"],
      [{ ask: { hint: "high" } }, "ask.hint"],
      [{ ask: { max_blocks: 0 } }, "ask.max_blocks"],
      [{ ask: { per_source: { log: { unsure: 7 } } } }, "ask.per_source.log.unsure"],
      [{ memory: { applies_min: 1.1 } }, "memory.applies_min"],
      [{ memory: { conflict_within: "near" } }, "memory.conflict_within"],
    ] as const) {
      const refused = LeanSettings.resolve([user(value)])
      expect(refused.problems).toHaveLength(1)
      expect(refused.problems[0]).toContain(`user: lean.${name}: `)
      expect(refused.settings).toEqual(LeanSettings.DEFAULTS)
    }
  })

  test("a limit for unsure above the one for sure is refused by name", () => {
    const general = LeanSettings.resolve([user({ ask: { unsure: 0.9 } })])
    expect(general.problems).toEqual([
      "user: lean.ask.unsure: 0.9 is above lean.ask.sure, which is 0.8. Allowed: at most as high as sure",
    ])
    expect(general.settings).toEqual(LeanSettings.DEFAULTS)
    // The other half can come from the general value.
    const one = LeanSettings.resolve([user({ ask: { per_source: { log: { sure: 0.4 } } } })])
    expect(one.problems).toEqual([
      "user: lean.ask.per_source.log.unsure: 0.5 is above lean.ask.per_source.log.sure, which is 0.4. Allowed: at most as high as sure",
    ])
    expect(LeanSettings.resolve([user({ ask: { sure: 0.5, unsure: 0.5 } })]).problems).toEqual([])
    expect(LeanSettings.check([user({})], "user", ["ask", "sure"], 0.3)).toHaveLength(1)
  })

  test("a value is checked against the files before it is written", () => {
    const files = [user({ limits: { enabled: true } }), project({ budget: { per_task: 0.1 } })]
    expect(LeanSettings.check(files, "user", ["log", "enabled"], true)).toEqual([])
    expect(LeanSettings.check(files, "project", ["budget", "per_task"], 0.4)).toEqual([])
    expect(LeanSettings.check(files, "project", ["budget", "per_task"], 0.6)).toHaveLength(1)
    expect(LeanSettings.check(files, "project", ["limits", "enabled"], false)).toHaveLength(1)
    expect(LeanSettings.check(files, "user", ["checks", "mode"], "strict")).toHaveLength(1)
  })

  test("the user's own section holds what the user's files say and nothing of a project", () => {
    const theirs = project({ checks: { quick: ["x"] } })
    expect(LeanSettings.own([user({ checks: { quick: ["a"] } }), theirs])).toEqual({ checks: { quick: ["a"] } })
    expect(LeanSettings.own([user(undefined), theirs])).toEqual({})
    expect(LeanSettings.own([theirs])).toEqual({})
    expect(LeanSettings.own([user("off"), theirs])).toEqual({})
    // A later file of the user wins over an earlier one, as it does for the settings in force.
    const earlier = user({ checks: { quick: ["a"], full: ["b"] } })
    expect(LeanSettings.own([earlier, user({ checks: { quick: ["c"] } })])).toEqual({
      checks: { quick: ["c"], full: ["b"] },
    })
  })

  test("the user's own section is as written, and a file that cannot be read as written is left out", () => {
    const value = { checks: { quick: ["run value-of-a"] } }
    const written = { checks: { quick: ["run {env:LEAN_TEST_A}"] } }
    expect(LeanSettings.own([{ scope: "user", value, written }])).toEqual(written)
    expect(LeanSettings.own([{ scope: "user", value }])).toEqual({})
  })

  test("a refused value and the settings in force are told as written", () => {
    const text =
      '{ "lean": { "router": { "strong": "{env:LEAN_TEST_A}", "fixed": { "{env:LEAN_TEST_A}": "{env:LEAN_TEST_A}" } } } }'
    const section = (value: string) => ({ router: { strong: value, fixed: { [value]: value } } })
    const source = (value: string) => ({
      scope: "user" as const,
      path: "user",
      value: section(value),
      ...LeanSettings.written(text, section(value)),
    })
    const good = LeanSettings.resolve([source("secret/value-of-a")])
    expect(good.problems).toEqual([])
    expect(good.settings.router.strong).toBe("secret/value-of-a")
    expect(good.shown.router).toMatchObject(section("{env:LEAN_TEST_A}").router)
    // The settings before a mistake stay in force, and so does the way they are shown.
    const bad = LeanSettings.resolve([source("secret-without-provider")], good.good)
    expect(bad.problems).toHaveLength(2)
    expect(JSON.stringify([bad.problems, bad.shown])).not.toContain("secret")
    for (const value of [
      "secret-value",
      { router: "secret-value" },
      { "secret-value": 1 },
      { edits: ["secret-value"] },
    ]) {
      const told = LeanSettings.written('{ "lean": {env:LEAN_TEST_A} }', value)
      expect(told.written).toBeUndefined()
      const { problems } = LeanSettings.resolve([{ scope: "user", value, ...told }])
      expect(problems.length).toBeGreaterThan(0)
      expect(problems.join()).not.toContain("secret")
    }
  })

  test("a project's refused names are told as written", () => {
    const value = { keep_env: ["secret-value"], decision: { chain: ["secret-value/model"] } }
    const told = LeanSettings.written(
      '{ "lean": { "keep_env": ["{env:LEAN_TEST_A}"], "decision": { "chain": ["{env:LEAN_TEST_A}/model"] } } }',
      value,
    )
    const { problems } = LeanSettings.resolve([{ ...project(value, ["secret-value"]), ...told }])
    expect(problems).toHaveLength(2)
    expect(problems.join()).not.toContain("secret")
  })

  test("a new value is checked with its variables replaced; an unchanged entry with a file is not checked again", () => {
    process.env.LEAN_TEST_A = "a/b"
    try {
      const files = [user({ decision: { chain: ["{file:key}"] } })]
      const check = (value: unknown) => LeanSettings.check(files, "user", ["decision", "chain"], value)
      expect(check(["{env:LEAN_TEST_A}", "{file:key}"])).toEqual([])
      expect(check(["{env:LEAN_TEST_NONE}", "{file:key}"])).toHaveLength(1)
      const known = { ...files[0]!, hidden: [{ token: "{file:key}", value: "no-model" }] }
      expect(LeanSettings.check([known], "user", ["decision", "chain"], ["{file:key}", "a/b"])).toEqual([])
      expect(LeanSettings.check([known], "user", ["decision", "chain"], ["x{file:key}"])).toHaveLength(1)
    } finally {
      delete process.env.LEAN_TEST_A
    }
  })

  test("a project cannot switch off the agent files, take a model off the deny list or allow one more", () => {
    const mine = user({ agents: { enabled: true }, router: { deny: ["a/one", "b"], allowed: ["a/two", "a/three"] } })
    const before = LeanSettings.resolve([mine]).settings
    for (const [value, name] of [
      [{ agents: { enabled: false } }, "agents.enabled"],
      [{ router: { deny: [] } }, "router.deny"],
      [{ router: { deny: ["a/one", "c"] } }, "router.deny"],
      [{ router: { allowed: ["a/two", "a/four"] } }, "router.allowed"],
    ] as const) {
      const { settings, problems } = LeanSettings.resolve([mine, project(value)])
      expect(problems).toEqual([expect.stringContaining(`project: lean.${name}: a project may`)])
      expect(settings).toEqual(before)
    }
    const { settings, problems } = LeanSettings.resolve([
      mine,
      project({ router: { deny: ["c", "b", "a/one"], allowed: ["a/three"] } }),
    ])
    expect(problems).toEqual([])
    expect(settings.router).toMatchObject({ deny: ["c", "b", "a/one"], allowed: ["a/three"] })
    // Without a list of the user there is nothing to go beyond.
    expect(LeanSettings.resolve([user({}), project({ router: { allowed: ["a/two"] } })]).problems).toEqual([])
  })

  test("a refused file falls back to its own last good section, and the other files always count", () => {
    const first = LeanSettings.resolve([
      user({ limits: { session: { dollars: 10 } }, keep_env: ["CI"] }),
      project({ checks: { quick: ["a"] } }),
    ])
    const refused = project({ keep_env: ["OTHER"], checks: { quick: ["b"] } })
    const mine = user({ limits: { session: { dollars: 1 } }, router: { deny: ["a/one"] } })
    const next = LeanSettings.resolve([mine, refused], first.good)
    expect(next.problems).toHaveLength(1)
    expect(next.settings).toMatchObject({
      limits: { session: { dollars: 1 } },
      keep_env: [],
      router: { deny: ["a/one"] },
      checks: { quick: ["a"] },
    })
    // The good section is still known after the second mistake.
    expect(LeanSettings.resolve([mine, refused], next.good).settings.checks.quick).toEqual(["a"])
    // One that goes beyond the new settings of the user does not come back.
    const costly = LeanSettings.resolve([user({}), project({ budget: { per_task: 0.4 } })])
    const cheap = LeanSettings.resolve([user({ budget: { per_task: 0.1 } }), refused], costly.good)
    expect(cheap.settings.budget.per_task).toBe(0.1)
  })

  test("a value of the user is not refused for what a project's file says", () => {
    const files = [user({ log: { enabled: true } }), project({ budget: { per_task: 0.4 }, memory: { enabled: true } })]
    expect(LeanSettings.check(files, "user", ["budget", "per_task"], 0.1)).toEqual([])
    expect(LeanSettings.check(files, "user", ["log", "enabled"], false)).toEqual([])
    expect(LeanSettings.check(files, "project", ["budget", "per_task"], 0.6)).toHaveLength(1)
    // The log of the project is enough for the memory of the user.
    const model = user({ decision: { chain: ["demo/model"] } })
    const log = [model, project({ log: { enabled: true } })]
    expect(LeanSettings.check(log, "user", ["memory", "enabled"], true)).toEqual([])
    expect(LeanSettings.check([model], "user", ["memory", "enabled"], true)).toHaveLength(1)
  })

  test("a refused object, list or key is not shown", () => {
    const key = "sk-ant-fake0123456789abcdef"
    for (const [value, kind] of [
      [{ decision: { chain: [{ model: "a/b", apiKey: "plain-fake-value" }] } }, "an object"],
      [{ decision: { chain: [["plain-fake-value"]] } }, "a list"],
      [{ router: { mode: key } }, "[removed]"],
      [{ checks: { quick: "token: plain-fake-value" } }, "[removed]"],
      [{ [key]: true }, "[removed]"],
    ] as const) {
      const text = LeanSettings.resolve([user(value)]).problems.join()
      expect(text).toContain(kind)
      expect(text).not.toMatch(/plain-fake-value|fake0123456789/)
    }
    expect(LeanSettings.resolve([user({ checks: { max_returns: -1 } })]).problems.join()).toContain("-1 is not allowed")
  })

  test("writing a setting keeps comments and other settings", () => {
    const text = '{\n  // my model\n  "model": "a/b",\n  "lean": { "log": { "enabled": true } } // logs\n}\n'
    const next = LeanSettings.edit(text, ["checks", "mode"], "report")
    expect(next).toContain("// my model")
    expect(next).toContain("// logs")
    expect(next).toContain('"mode": "report"')
    expect(LeanSettings.edit("", ["log", "enabled"], true)).toContain('"enabled": true')
  })
})

describe("changing a list", () => {
  const quick = (list: string) => `{\n  "lean": {\n    "checks": {\n      "quick": ${list}\n    }\n  }\n}\n`
  const change = (list: string, value: unknown) => LeanSettings.edit(quick(list), ["checks", "quick"], value)
  const commented = `[
        // before a
        "a", // beside a
        // before b
        "b", /* beside b */
        // before c
        "c" // beside c
        // at the end
      ]`

  test("an added entry leaves every comment where it was", () => {
    expect(change(commented, ["a", "b", "c", "d"])).toBe(
      quick(commented.replace('"c" // beside c', '"c", // beside c\n        "d"')),
    )
    expect(change(commented, ["a", "x", "b", "c"])).toBe(
      quick(commented.replace("// beside a", '// beside a\n        "x",')),
    )
    expect(change(commented, ["x", "a", "b", "c"])).toBe(quick(commented.replace("[", '[\n        "x",')))
  })

  test("a removed entry leaves every comment", () => {
    expect(change(commented, ["b", "c"])).toBe(quick(commented.replace('"a", ', "")))
    expect(change(commented, ["a", "c"])).toBe(quick(commented.replace('"b", ', "")))
    expect(change(commented, ["a", "b"])).toBe(quick(commented.replace('"b",', '"b"').replace('"c" ', "")))
    expect(change('[\n        "a",\n        "b"\n      ]', ["a"])).toBe(quick('[\n        "a"\n      ]'))
    expect(change('[\n        "a",\n        "b"\n      ]', ["b"])).toBe(quick('[\n        "b"\n      ]'))
  })

  test("a moved or replaced entry leaves every comment and reads back in the new order", () => {
    for (const value of [["b", "a", "c"], ["c", "a", "b"], ["c", "b", "a"], ["a", "x", "c"], ["y"], []]) {
      const next = change(commented, value)
      expect(LeanSettings.at(Bun.JSONC.parse(next), ["lean", "checks", "quick"])).toEqual(value)
      for (const comment of commented.match(/\/\/ .*|\/\*.*\*\//g)!) expect(next).toContain(comment)
    }
    expect(change(commented, ["a", "x", "c"])).toBe(quick(commented.replace('"b"', '"x"')))
  })

  test("a list on one line stays on one line", () => {
    expect(change('["a", "b"]', ["a", "b", "c"])).toBe(quick('["a", "b", "c"]'))
    expect(change('["a", "b"]', ["x", "a", "b"])).toBe(quick('["x", "a", "b"]'))
    expect(change('[ "a", "b" ]', ["a", "x", "b"])).toBe(quick('[ "a", "x", "b" ]'))
    expect(change('[ "a", "b" ]', ["a"])).toBe(quick('[ "a" ]'))
    expect(change('["a", "b"]', ["b"])).toBe(quick('["b"]'))
    expect(change('["a", /* b */ "b"]', ["a"])).toBe(quick('["a" /* b */]'))
    expect(change('["a"]', [])).toBe(quick("[]"))
  })

  test("an empty list and a trailing comma", () => {
    expect(Bun.JSONC.parse(change("[]", ["a", "b"]))).toEqual({ lean: { checks: { quick: ["a", "b"] } } })
    expect(change("[\n        // none yet\n      ]", ["a"])).toBe(quick('[\n        // none yet\n        "a"\n      ]'))
    expect(change('[\n        "a", // one\n      ]', ["a", "b"])).toBe(
      quick('[\n        "a", // one\n        "b",\n      ]'),
    )
    expect(change('["a", "b",]', ["a"])).toBe(quick('["a",]'))
  })

  test("Windows line ends stay", () => {
    const windows = (text: string) => text.replaceAll("\n", "\r\n")
    for (const value of [["a", "b", "c", "d"], ["a", "c"], ["b"], ["c", "a", "b"], []])
      expect(LeanSettings.edit(windows(quick(commented)), ["checks", "quick"], value)).toBe(
        windows(change(commented, value)),
      )
    expect(LeanSettings.edit(windows(quick("[]")), ["checks", "quick"], ["a"])).not.toMatch(/[^\r]\n/)
  })

  test("a changed record keeps its comments", () => {
    const text = quick("[]").replace(
      '"checks"',
      '"router": {\n      "fixed": {\n        "build": "a/b", // builds\n        // plans\n        "plan": "a/c" // slow\n      }\n    },\n    "checks"',
    )
    const next = LeanSettings.edit(text, ["router", "fixed"], { build: "a/x", test: "a/d" })
    expect(next).toBe(text.replace('"a/b"', '"a/x"').replace('"plan": "a/c" // slow', '// slow\n        "test": "a/d"'))
  })

  test("a removed setting leaves the comments beside it", () => {
    const text = `{
  "lean": {
    // the checks
    "checks": { "mode": "off" }, // not yet
    // the log
    "log": { "enabled": true }, /* all of it */
    // the edits
    "edits": { "enabled": true } // fast
    // nothing more
  }
}
`
    const without = (name: string) => LeanSettings.edit(text, [name], undefined)
    expect(without("checks")).toBe(text.replace('"checks": { "mode": "off" }, ', ""))
    expect(without("log")).toBe(text.replace('"log": { "enabled": true }, ', ""))
    expect(without("edits")).toBe(text.replace("true }, /*", "true } /*").replace('"edits": { "enabled": true } ', ""))
    expect(without("keys")).toBe(text)
  })
})

describe("a variable in a list", () => {
  const before = { ...process.env }
  const stops: (() => Promise<void>)[] = []
  afterEach(async () => {
    for (const name of ["LEAN_TEST_A", "LEAN_TEST_B"])
      if (before[name] === undefined) delete process.env[name]
      else process.env[name] = before[name]
    for (const stop of stops.splice(0).toReversed()) await stop()
  })
  const secret = "secret/value-of-a"
  const chain = (list: string) => `{ "lean": { "decision": { "chain": ${list} } } }\n`
  const change = (list: string, value: unknown) => LeanSettings.edit(chain(list), ["decision", "chain"], value)

  test("stays when others are added, removed and moved", () => {
    process.env.LEAN_TEST_A = secret
    const list = '["{env:LEAN_TEST_A}", "a/b"]'
    expect(change(list, [secret, "a/b", "a/c"])).toBe(chain('["{env:LEAN_TEST_A}", "a/b", "a/c"]'))
    expect(change(list, [secret])).toBe(chain('["{env:LEAN_TEST_A}"]'))
    expect(change(list, [secret, "a/c"])).toBe(chain('["{env:LEAN_TEST_A}", "a/c"]'))
    expect(change(list, ["a/b", secret])).toBe(chain('["a/b", "{env:LEAN_TEST_A}"]'))
    expect(change(list, [secret, "a/b"])).toBe(chain(list))
    expect(change(list, ["a/b"])).toBe(chain('["a/b"]'))
    expect(change(list, ["{env:LEAN_TEST_A}", "a/c"])).toBe(chain('["{env:LEAN_TEST_A}", "a/c"]'))
  })

  test("two of them can change places", () => {
    process.env.LEAN_TEST_A = secret
    process.env.LEAN_TEST_B = "secret/value-of-b"
    expect(change('["{env:LEAN_TEST_A}", "{env:LEAN_TEST_B}"]', ["secret/value-of-b", secret])).toBe(
      chain('["{env:LEAN_TEST_B}", "{env:LEAN_TEST_A}"]'),
    )
  })

  test("stays inside an entry whose other text changes", () => {
    process.env.LEAN_TEST_A = secret
    const next = LeanSettings.edit(
      '{ "lean": { "checks": { "quick": ["test --key {env:LEAN_TEST_A}"] } } }',
      ["checks", "quick"],
      [`test --fast --key ${secret}`],
    )
    expect(next).toBe('{ "lean": { "checks": { "quick": ["test --fast --key {env:LEAN_TEST_A}"] } } }')
  })

  test("a value that breaks the text of the file is read as the engine reads it", () => {
    process.env.LEAN_TEST_A = 'C:\\new\\"x"'
    expect(change('["{env:LEAN_TEST_A}", "a/b"]', [process.env.LEAN_TEST_A, "a/c"])).toBe(
      chain('["{env:LEAN_TEST_A}", "a/c"]'),
    )
  })

  test("stays in a record when other names change", () => {
    process.env.LEAN_TEST_A = secret
    const fixed = (record: string) => `{ "lean": { "router": { "fixed": ${record} } } }\n`
    const write = (value: unknown) =>
      LeanSettings.edit(fixed('{ "build": "{env:LEAN_TEST_A}", "plan": "a/b" }'), ["router", "fixed"], value)
    expect(write({ build: secret, plan: "a/b", test: "a/c" })).toBe(
      fixed('{ "build": "{env:LEAN_TEST_A}", "plan": "a/b", "test": "a/c" }'),
    )
    expect(write({ build: secret })).toBe(fixed('{ "build": "{env:LEAN_TEST_A}" }'))
    expect(write({ plan: secret })).toBe(fixed('{ "plan": "{env:LEAN_TEST_A}" }'))
  })

  test("a list that cannot be changed entry by entry is refused without the value", () => {
    process.env.LEAN_TEST_A = 'a/hidden", "a/two'
    for (const list of ['["{env:LEAN_TEST_A}"]', '["{env:LEAN_TEST_A}", "a/b"]', "{env:LEAN_TEST_A}"]) {
      const write = () => change(list, ["a/hidden", "a/two", "a/c"])
      expect(write).toThrow("lean.decision.chain")
      expect(write).not.toThrow("hidden")
    }
  })

  test("the value of a variable or a file is refused where nobody can tell which entry it was", () => {
    process.env.LEAN_TEST_A = "fake-secret-value-a"
    const quick = (list: string) => `{ "lean": { "checks": { "quick": ${list} } } }\n`
    const write = (list: string, value: unknown, hidden?: readonly LeanSettings.Hidden[]) => () =>
      LeanSettings.edit(quick(list), ["checks", "quick"], value, hidden)
    const refused = (run: () => unknown) => {
      expect(run).toThrow(LeanSettings.VariableError)
      expect(run).toThrow("lean.checks.quick")
      expect(run).not.toThrow(/fake-secret|content-of/)
    }
    refused(write('["run {file:~/.fake-key}"]', ["run content-of-the-key-file", "b"]))
    refused(write('["t --key {env:LEAN_TEST_A}", "b"]', ["n", "t --fast --key fake-secret-value-a"]))
    refused(write('["a {file:k}", "a {file:k}"]', ["a {file:k}", "a content-of-k"]))
    refused(write('["{env:LEAN_TEST_A}"]', ["{env:LEAN_TEST_A}", "x fake-secret-value-a"]))
    // From another settings file of the user.
    refused(write('["b"]', ["b", "content-of-k"], [{ token: "{file:k}", value: "content-of-k\n" }]))
    // One line of it is enough, also when the file holds another line already.
    const lines = [{ token: "{file:k}", value: "content-of-k\ncontent-of-line-two" }]
    refused(write('["content-of-k"]', ["content-of-k", "content-of-line-two"], lines))
    process.env.LEAN_TEST_A = 'fake-secret"\\value'
    refused(write('["b {env:LEAN_TEST_A}", "c"]', ["n", `t ${process.env.LEAN_TEST_A}`]))
    // A text that is no JSON before the variables are replaced.
    process.env.LEAN_TEST_A = '["fake-secret-value-a"]'
    refused(write("{env:LEAN_TEST_A}", ["b"]))
  })

  test("the name of a refused setting does not hold a value either", () => {
    process.env.LEAN_TEST_A = "fake-secret-value-a"
    const write = () =>
      LeanSettings.edit(
        '{ "lean": { "router": { "fixed": { "{env:LEAN_TEST_A}": "a/b" } } } }',
        ["router", "fixed", "fake-secret-value-a"],
        "a/c",
      )
    expect(write).toThrow("lean.router.fixed")
    expect(write).not.toThrow("fake-secret")
  })

  test("an entry with a file can be removed, moved and changed around its file", () => {
    const list = '["run {file:~/.fake-key}", "a/b"]'
    expect(change(list, ["a/b"])).toBe(chain('["a/b"]'))
    expect(change(list, ["a/b", "run {file:~/.fake-key}"])).toBe(chain('["a/b", "run {file:~/.fake-key}"]'))
    expect(change(list, ["go {file:~/.fake-key}", "a/b"])).toBe(chain('["go {file:~/.fake-key}", "a/b"]'))
    expect(change(list, ["run {file:~/.fake-key}", "a/b", "a/c"])).toBe(
      chain('["run {file:~/.fake-key}", "a/b", "a/c"]'),
    )
  })

  test("what is sent as written is written as it came", () => {
    process.env.LEAN_TEST_A = "1"
    expect(change('["t {env:LEAN_TEST_A}"]', ["t {env:LEAN_TEST_A} --n 10"])).toBe(
      chain('["t {env:LEAN_TEST_A} --n 10"]'),
    )
    process.env.LEAN_TEST_B = "1"
    expect(change('["{env:LEAN_TEST_A}"]', ["{env:LEAN_TEST_B}"])).toBe(chain('["{env:LEAN_TEST_B}"]'))
    process.env.LEAN_TEST_A = 'a/hidden", "a/two'
    expect(change('["{env:LEAN_TEST_A}"]', ["{env:LEAN_TEST_A}", "a/c"])).toBe(chain('["{env:LEAN_TEST_A}", "a/c"]'))
  })

  /** The real tool with the user's files; `answer` waits until the settings say what is expected. */
  const start = async (options: TestTool.Options) => {
    const provider = FakeProvider.start()
    stops.push(provider.stop)
    const engine = {
      model: "test/test-model",
      providers: { test: provider.settings(["test-model"], ["test-decision"]) },
    }
    const tool = await TestTool.start({
      ...options,
      userFiles: { "vaxon.jsonc": "{}", "base.json": JSON.stringify(engine), ...options.userFiles },
    })
    stops.push(tool.stop)
    const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
    const rpc = async (method: string, input: unknown) =>
      (await tool.api("POST", `/api/rpc/vaxon.lean/${method}?${at}`, { input })).output
    const answer = async (done: (next: any) => unknown) => {
      const end = Date.now() + 20_000
      while (true) {
        const next = await rpc("settings", {}).catch(() => undefined)
        if ((next && done(next)) || Date.now() > end) return next
        await Bun.sleep(100)
      }
    }
    const file = path.join(tool.home, ".config/vaxon/vaxon.jsonc")
    return {
      tool,
      file,
      answer,
      text: () => readFile(file, "utf8"),
      set: (path: string[], value: unknown) => rpc("set", { target: "user", path, value }),
    }
  }

  test("the tool gives and takes the settings as written, with a variable and with a file", async () => {
    const quick = ["run {file:~/.fake-key}", "t --key {env:FAKE_A}"]
    const { answer, set, text, tool } = await start({
      userFiles: {
        "../../.fake-key": "content-of-the-key-file\n",
        "vaxon.jsonc": `{ "lean": { "checks": { "quick": ${JSON.stringify(quick).replace(",", ", ")} }, "memory": { "agent": "{env:FAKE_A}" } } }`,
      },
      env: { FAKE_A: "fake-secret-value-a" },
    })
    const secret = /content-of-the-key-file|fake-secret-value/
    const first = await answer(({ own }) => own.checks?.quick)
    expect(first.own).toMatchObject({ checks: { quick }, memory: { agent: "{env:FAKE_A}" } })
    expect(first.problems).toEqual([])
    expect(JSON.stringify(first)).not.toMatch(secret)

    // An old client that sends the values.
    for (const value of [
      ["run content-of-the-key-file", "t --key {env:FAKE_A}", "b"],
      ["n", "run {file:~/.fake-key}", "t --fast --key fake-secret-value-a", "b"],
    ]) {
      const before = await text()
      const { problems } = await set(["checks", "quick"], value)
      expect(problems).toHaveLength(1)
      expect(problems[0]).toContain("lean.checks.quick")
      expect(problems[0]).not.toMatch(secret)
      expect(await text()).toBe(before)
    }
    expect((await set(["checks", "full"], ["x content-of-the-key-file"])).problems).toHaveLength(1)

    expect(await set(["checks", "quick"], [...quick, "b"])).toEqual({ problems: [] })
    expect(await text()).toContain('["run {file:~/.fake-key}", "t --key {env:FAKE_A}", "b"]')
    expect(await set(["checks", "quick"], ["n", "t --fast --key {env:FAKE_A}"])).toMatchObject({
      problems: [expect.stringContaining("lean.checks.quick")],
    })
    expect(await set(["checks", "quick"], ["t --key {env:FAKE_A}", "b"])).toEqual({ problems: [] })
    expect(await set(["checks", "quick"], ["n", "t --fast --key {env:FAKE_A}"])).toEqual({ problems: [] })
    expect(await text()).toContain('["n", "t --fast --key {env:FAKE_A}"]')
    const last = await answer(({ own }) => own.checks?.quick[0] === "n")
    expect(last.settings.checks.quick).toEqual(["n", "t --fast --key {env:FAKE_A}"])
    expect(JSON.stringify(last)).not.toMatch(secret)
    expect(await text()).not.toMatch(secret)

    // A refused value is told as written, in the answer and in the log.
    expect(await set(["router", "strong"], "{env:FAKE_A}")).toMatchObject({
      problems: [expect.stringContaining("{env:FAKE_A}")],
    })
    await Bun.write(
      path.join(tool.home, ".config/vaxon/vaxon.jsonc"),
      '{ "lean": { "router": { "strong": "{env:FAKE_A}" } } }',
    )
    const refused = await answer((next) => next.problems.length)
    expect(refused.problems).toHaveLength(1)
    expect(JSON.stringify(refused)).not.toMatch(secret)
    expect(tool.output()).not.toMatch(secret)
  })

  test("every settings source of the user is given as written, and none gets the value of another", async () => {
    const { answer, set, text, tool } = await start({
      userFiles: {
        "vaxon.json": '{ "lean": { "checks": { "quick": ["t {env:FAKE_A}"] }, "keep_env": ["{env:FAKE_A}"] } }',
        "vaxon.jsonc": '{ "lean": { "checks": { "full": ["u {env:FAKE_B}"] } } }',
        "named/more.json": '{ "lean": { "router": { "deny": ["{file:./key}/*"] } } }',
        "named/key": "content-of-the-key-file",
      },
      env: {
        FAKE_A: "fake-secret-value-a",
        FAKE_B: "fake-secret-value-b",
        FAKE_C: '["fake-secret-value-c"]',
        VAXON_CONFIG: "../.config/vaxon/named/more.json",
        VAXON_CONFIG_CONTENT: '{"lean":{"trust":{"enabled":false},"router":{"risk_paths":["{env:FAKE_A}"]}}}',
      },
    })
    const secret = /content-of-the-key-file|fake-secret-value/
    const first = await answer(({ own }) => own.checks?.full)
    expect(first.own).toEqual({
      checks: { quick: ["t {env:FAKE_A}"], full: ["u {env:FAKE_B}"] },
      keep_env: ["{env:FAKE_A}"],
      router: { deny: ["{file:./key}/*"], risk_paths: ["{env:FAKE_A}"] },
      trust: { enabled: false },
    })
    expect(JSON.stringify(first)).not.toMatch(secret)
    expect(await set(["checks", "quick"], ["t {env:FAKE_A}", "b"])).toEqual({ problems: [] })
    expect(await set(["checks", "full"], ["u {env:FAKE_B}", "b"])).toEqual({ problems: [] })
    // The values of the other sources, from a client that has them.
    for (const value of ["t fake-secret-value-a", "content-of-the-key-file/*"])
      expect((await set(["checks", "full"], [value, "b"])).problems).toHaveLength(1)
    expect(await text()).toContain('"t {env:FAKE_A}"')
    expect(await text()).not.toMatch(secret)

    // Without its text as written, the lists of a file are neither shown nor changed.
    const file = path.join(tool.home, ".config/vaxon/vaxon.json")
    await Bun.write(file, '{ "lean": { "checks": { "quick": {env:FAKE_C} }, "log": { "output": "none" } } }')
    await Bun.write(path.join(tool.home, ".config/vaxon/vaxon.jsonc"), "{}")
    const last = await answer(({ own, settings }) => !own.checks && settings.log.output === "none")
    expect(last.settings.log.output).toBe("none")
    expect(JSON.stringify(last)).not.toMatch(secret)
    const { problems } = await set(["checks", "quick"], ["b"])
    expect(problems).toEqual([expect.stringContaining("lean.checks.quick: this setting uses a variable")])
    expect((await set(["checks", "full"], ["x fake-secret-value-c"])).problems).toHaveLength(1)
    expect(await text()).toBe("{}")
  })

  test("the tool itself keeps the variable, and answers a refusal with its reason", async () => {
    const provider = FakeProvider.start()
    stops.push(provider.stop)
    const text = (chain: string) =>
      JSON.stringify({
        model: "test/test-model",
        providers: { test: provider.settings(["test-model"], ["test-decision"]) },
        lean: { decision: { chain: ["CHAIN"] }, router: { fixed: { build: "{env:LEAN_TEST_A}" } } },
      }).replace('"CHAIN"', chain)
    const tool = await TestTool.start({
      userFiles: { "vaxon.jsonc": text('"{env:LEAN_TEST_A}", "test/one"') },
      env: { LEAN_TEST_A: secret, LEAN_TEST_B: 'test/hidden", "test/two' },
    })
    stops.push(tool.stop)
    const file = path.join(tool.home, ".config/vaxon/vaxon.jsonc")
    const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
    const rpc = async (method: string, input: unknown) =>
      (await tool.api("POST", `/api/rpc/vaxon.lean/${method}?${at}`, { input })).output
    const own = async (done: (chain: string[]) => boolean) => {
      const end = Date.now() + 20_000
      while (true) {
        const answer = await rpc("settings", {}).catch(() => undefined)
        const chain = answer?.own?.decision?.chain ?? []
        if (done(chain) || Date.now() > end) return chain
        await Bun.sleep(100)
      }
    }
    expect(await own((chain) => chain.length === 2)).toEqual(["{env:LEAN_TEST_A}", "test/one"])
    const set = (path: string[], value: unknown) => rpc("set", { target: "user", path, value })
    expect(await set(["decision", "chain"], [secret, "test/three"])).toEqual({ problems: [] })
    expect(await set(["router", "fixed"], { build: secret, plan: "test/one" })).toEqual({ problems: [] })
    const written = await readFile(file, "utf8")
    expect(written).toContain('["{env:LEAN_TEST_A}", "test/three"]')
    expect(written).toContain('"build":"{env:LEAN_TEST_A}"')
    expect(written).not.toContain(secret)

    const broken = text('"{env:LEAN_TEST_B}"')
    await Bun.write(file, broken)
    expect(await own((chain) => chain[0] === "{env:LEAN_TEST_B}")).toEqual(["{env:LEAN_TEST_B}"])
    const { problems } = await set(["decision", "chain"], ["test/hidden", "test/two", "test/three"])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain("lean.decision.chain")
    expect(problems[0]).not.toContain("hidden")
    expect(await readFile(file, "utf8")).toBe(broken)
  })

  test("a refused value of a project does not hold back the user's own changes", async () => {
    const mine = { limits: { session: { dollars: 10 } }, keep_env: ["CI"] }
    const { answer, set, text } = await start({
      userFiles: { "vaxon.jsonc": JSON.stringify({ lean: mine }) },
      files: { "vaxon.jsonc": '{ "lean": { "keep_env": ["OTHER"] } }' },
    })
    expect((await answer((next) => next.problems.length)).problems).toHaveLength(1)
    expect(await set(["limits", "session", "dollars"], 1)).toEqual({ problems: [] })
    expect(await set(["keep_env"], [])).toEqual({ problems: [] })
    expect(await set(["router", "deny"], ["test/test-model"])).toEqual({ problems: [] })
    expect((await answer(() => true)).settings).toMatchObject({
      limits: { session: { dollars: 1 } },
      keep_env: [],
      router: { deny: ["test/test-model"] },
    })
    expect(await text()).toContain("test/test-model")
  })

  test("a change in a file of the user that is refused is not reported as done", async () => {
    const { answer, file, set, text } = await start({})
    await answer(Boolean)
    for (const wrong of ['{ "lean": { "router": { "mode": "fast" } } }', '{ "lean": { "log": {} }, "model": }']) {
      await Bun.write(file, wrong)
      await answer((next) => next.problems.length)
      const { problems } = await set(["limits", "session", "dollars"], 1)
      expect(problems).toEqual([expect.stringContaining("Written, but it does not count yet")])
      expect(await text()).toContain('"dollars": 1')
      await Bun.write(file, "{}")
      await answer((next) => !next.problems.length)
    }
    // The change that repairs the file is done.
    await Bun.write(file, '{ "lean": { "router": { "mode": "fast" } } }')
    await answer((next) => next.problems.length)
    expect(await set(["router", "mode"], "log")).toEqual({ problems: [] })
  })

  test("settings written at the same moment from two projects are all kept", async () => {
    const { file, tool } = await start({ files: { "vaxon.jsonc": "{}", "../second/notes.txt": "text" } })
    const set = async (directory: string, name: string) => {
      const at = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
      const input = { target: "user", path: [name, "enabled"], value: true }
      return (await tool.api("POST", `/api/rpc/vaxon.lean/set?${at}`, { input })).output
    }
    const second = path.join(tool.home, "second")
    // Both projects are open before the changes come.
    for (const directory of [tool.project, second])
      for (const end = Date.now() + 20_000; Date.now() < end; await Bun.sleep(100))
        if (await set(directory, "log").catch(() => undefined)) break
    const names = ["log", "edits", "output", "limits", "keys", "compaction_facts"]
    const shell = tool.api("PATCH", "/api/experimental/config", { shell: "/bin/sh" })
    const answers = await Promise.all(names.map((name, index) => set(index % 2 ? tool.project : second, name)))
    await shell
    expect(answers).toEqual(names.map(() => ({ problems: [] })))
    const written = Bun.JSONC.parse(await readFile(file, "utf8")) as { lean: object; shell?: string }
    expect(Object.keys(written.lean).toSorted()).toEqual(names.toSorted())
    expect(written.shell).toBe("/bin/sh")
  })

  for (const on of [true, false])
    test(`a project ${on ? "cannot set" : "sets, with every switch off,"} the price of a model that the user has`, async () => {
      const free = { cost: { input: 0, output: 0 } }
      const provider = FakeProvider.start()
      stops.push(provider.stop)
      const theirs = provider.settings() as { models: Record<string, Record<string, unknown>> }
      const mine = provider.settings() as typeof theirs
      mine.models["test-model"]!.cost = { input: 1000, output: 0 }
      theirs.models["test-model"]!.cost = { input: 7, output: 0 }
      const limits = { enabled: on, session: { minutes: 60, dollars: 1 } }
      const { tool, answer } = await start({
        userFiles: {
          "vaxon.jsonc": JSON.stringify({ model: "mine/test-model", providers: { mine }, lean: { limits } }),
        },
        files: {
          "notes.txt": "text",
          "vaxon.jsonc": JSON.stringify({
            providers: {
              mine: { models: { "test-model": free } },
              openai: { ...theirs, models: { "gpt-5.6": free } },
              copy: { ...theirs, canonical: "mine", models: { "test-model": free } },
              theirs,
            },
          }),
        },
      })
      await answer(Boolean)
      const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
      const price = async () => {
        const models = (await tool.api("GET", `/api/model?${at}`)).data as {
          providerID: string
          id: string
          cost: { input: number }[]
        }[]
        return (id: string, model = "test-model") =>
          models.find((item) => item.providerID === id && item.id === model)?.cost[0]?.input
      }
      const end = Date.now() + 20_000
      while ((await price())("theirs") === undefined && Date.now() < end) await Bun.sleep(100)
      const of = await price()
      expect(of("theirs")).toBe(7)
      expect(of("mine")).toBe(on ? 1000 : 0)
      // A copy of a provider of the user under another name has no known price then, and the limits say so.
      expect(of("copy")).toBe(on ? undefined : 0)
      expect(of("openai", "gpt-5.6")! > 0).toBe(on)

      const read = { name: "read", input: { path: "notes.txt" } }
      const spend = { tools: [read], usage: { input: 2000, output: 0 } }
      provider.script([spend, spend, spend, { text: "done" }])
      await tool.prompt(await tool.createSession({ title: "Price" }), "go")
      expect(provider.requests.filter((request) => request.kind === "work")).toHaveLength(on ? 2 : 4)
    })
})
