import { describe, expect, test } from "bun:test"
import { LeanSettings } from "../src/settings"

const user = (value: unknown, providers?: string[]): LeanSettings.Source => ({
  scope: "user",
  path: "user",
  value,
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
    expect(on({ memory: { enabled: true }, log: { enabled: true } })).toEqual(["log", "decision", "memory"])
  })

  test("a refused value names the setting and what is allowed, and the last good settings stay", () => {
    const good = LeanSettings.resolve([user({ budget: { per_task: 1 } })]).settings
    const next = LeanSettings.resolve([user({ budget: { per_task: 2 }, router: { mode: "fast" } })], good)
    expect(next.settings).toEqual(good)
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
      expect(enabled(LeanSettings.resolve([user({ ...on, ...mistake })], LeanSettings.DEFAULTS).settings).keys).toBe(
        true,
      )
    }
    // A project that asks for too much money keeps its protections as well.
    const theirs = LeanSettings.resolve([user({}), project({ ...on, budget: { per_task: 9 } })])
    expect(theirs.problems).toHaveLength(1)
    expect(enabled(theirs.settings)).toMatchObject({ keys: true, limits: true })
    // A mistake never switches one off, and a value that is not a switch switches nothing on.
    const good = LeanSettings.resolve([user(on)]).settings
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

  test("the memory needs the log", () => {
    const { settings, problems } = LeanSettings.resolve([user({ memory: { enabled: true } })])
    expect(problems.join()).toContain("lean.memory.enabled")
    expect(settings.memory.enabled).toBe(false)
  })

  test("a value is checked against the files before it is written", () => {
    const files = [user({ limits: { enabled: true } }), project({ budget: { per_task: 0.1 } })]
    expect(LeanSettings.check(files, "user", ["log", "enabled"], true)).toEqual([])
    expect(LeanSettings.check(files, "project", ["budget", "per_task"], 0.4)).toEqual([])
    expect(LeanSettings.check(files, "project", ["budget", "per_task"], 0.6)).toHaveLength(1)
    expect(LeanSettings.check(files, "project", ["limits", "enabled"], false)).toHaveLength(1)
    expect(LeanSettings.check(files, "user", ["checks", "mode"], "strict")).toHaveLength(1)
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
