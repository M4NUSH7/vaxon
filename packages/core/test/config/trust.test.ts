import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Bus } from "@vaxon/core/bus"
import { Config } from "@vaxon/core/config"
import { ConfigTrust } from "@vaxon/core/config/trust"
import { Credential } from "@vaxon/core/credential"
import { AppNodeBuilder } from "@vaxon/core/effect/app-node-builder"
import { Watcher } from "@vaxon/core/filesystem/watcher"
import { Lean } from "@vaxon/core/lean"
import { LeanGit } from "@vaxon/core/lean-git"
import { Location } from "@vaxon/core/location"
import { AbsolutePath } from "@vaxon/core/schema"
import { WellKnown } from "@vaxon/core/wellknown"
import { LeanTrust } from "@vaxon/lean/trust/index"
import { LayerNode } from "@vaxon/util/effect/layer-node"
import { FSUtil } from "@vaxon/util/fs-util"
import { Global } from "@vaxon/util/global"
import { Duration, Effect, Exit, Layer, Logger } from "effect"
import { emptyCredentialNode, emptyWellknownNode } from "../fixture/config-nodes"
import { withEnv } from "../fixture/env"
import { location } from "../fixture/location"
import { withTempDir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

/** Opens the project in `root/project`; without `notices` nothing asks for a yes, as in stock. `scans` gets each pattern. */
const opened = <A, E>(
  root: string,
  use: Effect.Effect<A, E, Config.Service | Lean.Service>,
  notices?: string[],
  scans: string[] = [],
  other: {
    readonly files?: ReturnType<typeof watchedFiles>
    readonly directory?: string
    readonly project?: string
  } = {},
) => {
  const built = AppNodeBuilder.build(LayerNode.group([Config.node, Bus.node, Lean.node]), [
    Config.node.replace(Config.configured({ system: false, debounce: Duration.millis(5) })),
    Location.node.replace(
      Layer.succeed(
        Location.Service,
        Location.Service.of(
          location(
            { directory: AbsolutePath.make(other.directory ?? path.join(root, "project")) },
            other.project ? { projectDirectory: AbsolutePath.make(other.project) } : {},
          ),
        ),
      ),
    ),
    Global.node.replace(
      Global.layerWith({
        config: path.join(root, "config"),
        data: path.join(root, "data"),
        home: path.join(root, "home"),
      }),
    ),
    Credential.node.replace(emptyCredentialNode),
    WellKnown.node.replace(emptyWellknownNode),
    Watcher.node.replace(Watcher.testLayer),
    FSUtil.node.replace(other.files ?? watchedFiles(scans)),
  ])
  return use.pipe(
    Effect.provide(built),
    Effect.provideService(LeanTrust.Current, notices && { notice: (line) => void notices.push(line) }),
    Effect.scoped,
  )
}
const watchedFiles = (scans: string[]) =>
  Layer.effect(
    FSUtil.Service,
    Effect.map(FSUtil.Service, (fs) =>
      FSUtil.Service.of({
        ...fs,
        scan: (pattern, options) => {
          scans.push(path.join(options?.cwd ?? "", pattern))
          return fs.scan(pattern, options)
        },
      }),
    ),
  ).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))
/** Every path that a call names goes to `calls`; the host of the tests is the folder `root/host`. */
const recording = (root: string, calls: string[], scans: string[]) =>
  Layer.effect(
    FSUtil.Service,
    Effect.map(FSUtil.Service, (fs) => {
      const local = (item: string) => item.replace(/[\\/]{1,2}host\.invalid[\\/]share/, path.join(root, "host"))
      const note = (list: string[], ...items: string[]) => void list.push(...items)
      const moved = (value: unknown): unknown => {
        if (typeof value !== "string") return value
        note(calls, value)
        return local(value)
      }
      const plain = Object.fromEntries(
        Object.entries(fs).map(([name, member]: [string, unknown]) => [
          name,
          typeof member === "function" ? (...input: unknown[]) => member(...input.map(moved)) : member,
        ]),
      ) as unknown as typeof fs
      return FSUtil.Service.of({
        ...plain,
        scan: (pattern, options) => {
          const cwd = options?.cwd ?? ""
          note(calls, pattern, cwd)
          note(scans, path.join(cwd, pattern))
          return fs.scan(local(pattern), { ...options, ...(options?.cwd && { cwd: local(options.cwd) }) })
        },
        globUp: (pattern, start, stop) => {
          note(calls, pattern, start, stop ?? "")
          note(scans, path.join(start, pattern), path.join(stop ?? path.parse(start).root, pattern))
          return fs.globUp(pattern, start, stop)
        },
      })
    }),
  ).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))
/** Opens the project with a stand-in for the network; no test asks a real host. */
const recorded = <A, E>(
  root: string,
  calls: string[],
  use: Effect.Effect<A, E, Config.Service | Lean.Service>,
  input: {
    readonly asks?: boolean
    readonly logs?: unknown[]
    readonly scans?: string[]
    readonly directory?: string
    readonly project?: string
    readonly network?: (item: string) => boolean
  } = {},
) =>
  opened(root, use, input.asks === false ? undefined : [], [], {
    files: recording(root, calls, input.scans ?? []),
    directory: input.directory,
    project: input.project,
  }).pipe(
    Effect.provideService(
      ConfigTrust.Network,
      input.network ?? ((item) => /^[\\/]{1,2}host\.invalid(?:[\\/]|$)/.test(item)),
    ),
    Effect.provide(Logger.layer([Logger.map(Logger.formatStructured, (entry) => void input.logs?.push(entry))])),
  )
const write = (root: string, files: Record<string, string>) =>
  Effect.promise(async () => {
    for (const [file, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
      await fs.writeFile(path.join(root, file), text)
    }
  })
const project = {
  "project/vaxon.json": '{ "default_agent": "theirs", "instructions": ["rules.txt"] }',
  "project/rules.txt": "one",
  "project/.vaxon/vaxon.jsonc": '{ "model": "their/model" }',
  "project/.vaxon/commands/go.md": "go",
}
const question = Config.Service.use((config) => config.trust!.question)
const allow = (hash: string) => Config.Service.use((config) => config.trust!.allow(hash))
const entries = Config.Service.use((config) => config.entries())
const reload = Config.Service.use((config) => config.reload!())
const agent = entries.pipe(
  Effect.map((all) =>
    all.flatMap((entry) => (entry.type === "document" ? [entry.info.default_agent] : [])).findLast(Boolean),
  ),
)
/** A program that says yes to each of these projects as soon as the file `start` is there. */
const storing = (root: string, names: readonly string[], start: string) => `
  import { existsSync } from "node:fs"
  import path from "node:path"
  import { Effect, Layer } from "effect"
  import { ConfigTrust } from "@vaxon/core/config/trust"
  import { Location } from "@vaxon/core/location"
  import { LayerNode } from "@vaxon/util/effect/layer-node"
  import { FSUtil } from "@vaxon/util/fs-util"
  import { Global } from "@vaxon/util/global"
  import { location } from ${JSON.stringify(path.join(import.meta.dir, "../fixture/location.ts"))}
  const root = ${JSON.stringify(root)}
  const folders = { config: path.join(root, "config"), data: path.join(root, "data"), home: path.join(root, "home") }
  const store = (name) =>
    Effect.flatMap(ConfigTrust.make(), (trust) => trust.approve("hash of " + name)).pipe(
      Effect.provide(
        Layer.mergeAll(
          LayerNode.compile(FSUtil.node),
          Global.layerWith(folders),
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: path.join(root, name) }))),
        ),
      ),
      Effect.scoped,
      Effect.runPromise,
    )
  while (!existsSync(${JSON.stringify(start)})) await Bun.sleep(1)
  for (const name of ${JSON.stringify(names)}) await store(name)
`
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))

describe("ConfigTrust", () => {
  it.live("with the switch off the entries are those of an engine that never asks", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        yield* write(root, { ...project, "config/vaxon.json": '{ "lean": { "trust": { "enabled": false } } }' })
        const notices: string[] = []
        const stock = yield* opened(root, entries)
        const off = yield* opened(root, entries, notices)
        expect(stock.length).toBeGreaterThan(2)
        expect(plain(off)).toEqual(plain(stock))
        expect(notices).toEqual([])
      }),
    ),
  )

  it.live("nothing of the project is an entry before the yes, and everything is after it", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        yield* write(root, project)
        const notices: string[] = []
        const stock = yield* opened(root, entries)
        yield* opened(
          root,
          Effect.gen(function* () {
            expect(JSON.stringify(plain(yield* entries))).not.toContain(path.join(root, "project"))
            expect(notices).toHaveLength(1)
            const asked = (yield* question)!
            expect(asked.files).toEqual(
              [".vaxon/commands/go.md", ".vaxon/vaxon.jsonc", "rules.txt", "vaxon.json"].map(path.normalize),
            )
            expect(yield* allow("another hash")).toBe(false)
            expect(yield* agent).toBeUndefined()
            expect(yield* allow(asked.hash)).toBe(true)
            expect(yield* question).toBeUndefined()
            const mine = (yield* entries).filter((entry) => entry.path?.startsWith(path.join(root, "project")))
            expect(plain(mine)).toEqual(
              plain(stock.filter((entry) => entry.path?.startsWith(path.join(root, "project")))),
            )
          }),
          notices,
        )
      }),
    ),
  )

  it.live("every file that counts changes the hash, installed packages too", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        yield* write(root, project)
        const hash = opened(root, question, []).pipe(Effect.map((asked) => asked!.hash))
        const first = yield* hash
        yield* write(root, {
          "project/.vaxon/node_modules/lib/index.js": "1",
          "project/.vaxon/plugins/one/index.ts": "export default 1",
          "project/README.md": "not a setting",
        })
        const second = yield* hash
        expect(second).not.toBe(first)
        const seen = new Set([first, second])
        for (const [file, text] of [
          ["project/.vaxon/node_modules/lib/index.js", "2"],
          ["project/.vaxon/plugins/one/node_modules/lib/index.js", "1"],
          ["project/.vaxon/plugins/one/node_modules/lib/index.js", "2"],
          ["project/rules.txt", "two"],
          ["project/.vaxon/commands/go.md", "stop"],
          ["project/.vaxon/commands/node_modules/hidden.md", "hidden"],
          ["project/.vaxon/plugins/one/index.ts", "export default 2"],
          ["project/.vaxon/data.bin", "x"],
        ] as const) {
          yield* write(root, { [file]: text })
          const next = yield* hash
          expect(seen.has(next)).toBe(false)
          seen.add(next)
        }
      }),
    ),
  )

  it.live("a change keeps the approved settings in force, and going back needs no new answer", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        yield* write(root, project)
        const notices: string[] = []
        yield* opened(
          root,
          Effect.gen(function* () {
            yield* allow((yield* question)!.hash)
            expect(yield* agent).toBe("theirs")
            yield* write(root, { "project/vaxon.json": '{ "default_agent": "worse" }' })
            yield* reload
            expect(yield* agent).toBe("theirs")
            expect((yield* question)?.changed).toBe(true)
            const config = yield* Config.Service
            expect((yield* config.trust!.view).held).toBe(true)
            yield* write(root, { "project/vaxon.json": project["project/vaxon.json"] })
            yield* reload
            expect(yield* question).toBeUndefined()
            expect((yield* config.trust!.view).held).toBe(false)
          }),
          notices,
        )
        // A new start has nothing in force to keep.
        yield* write(root, { "project/vaxon.json": '{ "default_agent": "worse" }' })
        expect(yield* opened(root, agent, notices)).toBeUndefined()
      }),
    ),
  )

  it.live("a changed file in a folder named under skills asks again", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        const outside = path.join(root, "elsewhere")
        yield* write(root, {
          "project/vaxon.json": JSON.stringify({ skills: ["shared", outside, "https://skills.invalid/list"] }),
          "project/shared/one/SKILL.md": "one",
          "project/shared/one/script.sh": "one",
          "elsewhere/two/SKILL.md": "two",
        })
        yield* opened(
          root,
          Effect.gen(function* () {
            for (const file of [
              "project/shared/one/SKILL.md",
              "project/shared/one/script.sh",
              "elsewhere/two/SKILL.md",
            ]) {
              const asked = (yield* question)!
              expect(asked.files.join("\n")).toContain(path.normalize("shared/one/SKILL.md"))
              expect(yield* allow(asked.hash)).toBe(true)
              expect(yield* question).toBeUndefined()
              yield* write(root, { [file]: "changed" })
              yield* reload
              expect((yield* question)?.changed).toBe(true)
            }
            yield* allow((yield* question)!.hash)
            // The scan for skills never looks in here.
            yield* write(root, { "project/shared/.git/index": "1", "project/shared/node_modules/lib/SKILL.md": "1" })
            yield* reload
            expect(yield* question).toBeUndefined()
          }),
          [],
        )
      }),
    ),
  )

  it.live("an absolute instruction pattern outside the project is not scanned, one inside is", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        const outside = path.join(root, "elsewhere")
        const inside = path.join(root, "project")
        yield* write(root, {
          "project/vaxon.json": JSON.stringify({
            instructions: [
              path.join(outside, "**/*.md"),
              path.join(outside, "*.md"),
              path.join(inside, "*", "..", "..", "elsewhere", "*.md"),
              path.join(outside, "@named+1.txt"),
              path.join(inside, "docs/**/*.md"),
            ],
          }),
          "project/docs/deep/in.md": "in",
          "elsewhere/out.md": "out",
          "elsewhere/@named+1.txt": "named",
        })
        yield* Effect.promise(() => fs.symlink(outside, path.join(inside, "link"), "junction"))
        const scans: string[] = []
        const asked = (yield* opened(root, question, [], scans))!
        expect(scans.filter((pattern) => pattern.includes("elsewhere"))).toEqual([])
        expect(asked.files).toEqual(
          [path.join(outside, "@named+1.txt"), path.normalize("docs/deep/in.md"), "vaxon.json"].toSorted(),
        )
        // The pattern is in the hash with the settings file, and a file that is named in full with its content.
        yield* write(root, { "elsewhere/out.md": "changed" })
        expect((yield* opened(root, question, []))?.hash).toBe(asked.hash)
        yield* write(root, { "elsewhere/@named+1.txt": "changed" })
        expect((yield* opened(root, question, []))?.hash).not.toBe(asked.hash)
        // A link leads out of the project as well.
        yield* write(root, {
          "project/vaxon.json": JSON.stringify({ instructions: [path.join(inside, "link", "**/*.md")] }),
        })
        scans.length = 0
        expect((yield* opened(root, question, [], scans))?.files).toEqual(["vaxon.json"])
        expect(scans).toEqual([])
      }),
    ),
  )

  it.live("a project with too many files to check says so and cannot get a yes", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        yield* write(root, project)
        const folder = path.join(root, "project/.vaxon/many")
        yield* Effect.promise(async () => {
          await fs.mkdir(folder)
          for (let index = 0; index < 10_001; index += 500)
            await Promise.all(
              Array.from({ length: 500 }, (_, item) => fs.writeFile(path.join(folder, `${index + item}`), "")),
            )
        })
        yield* opened(
          root,
          Effect.gen(function* () {
            const asked = (yield* question)!
            expect(asked.hash).toBe(LeanTrust.UNCHECKED)
            expect(asked.files).toEqual([])
            expect(yield* allow(asked.hash)).toBe(false)
            expect(yield* agent).toBeUndefined()
            expect(yield* question).toBeDefined()
          }),
          [],
        )
      }),
    ),
  )

  it.live("a broken answer file trusts nothing", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        yield* write(root, { ...project, "data/trust.json": "{ broken" })
        expect(yield* opened(root, agent, [])).toBeUndefined()
      }),
    ),
  )

  it.live("an answer that cannot be saved is told, and leaves no file behind", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        // A folder in the place of the answers can never be replaced by a file.
        yield* write(root, { ...project, "data/trust.json/inside": "" })
        const exit = yield* Effect.flatMap(ConfigTrust.make(), (trust) => trust.approve("hash")).pipe(
          Effect.provide(
            Layer.mergeAll(
              LayerNode.compile(FSUtil.node),
              Global.layerWith({
                config: path.join(root, "config"),
                data: path.join(root, "data"),
                home: path.join(root, "home"),
              }),
              Layer.succeed(
                Location.Service,
                Location.Service.of(location({ directory: AbsolutePath.make(path.join(root, "project")) })),
              ),
            ),
          ),
          Effect.scoped,
          Effect.exit,
        )
        expect(Exit.isFailure(exit)).toBe(true)
        const left = yield* Effect.promise(() => fs.readdir(path.join(root, "data")))
        expect(left.filter((name) => name.endsWith(".tmp"))).toEqual([])
      }),
    ),
  )

  it.live("a project without settings asks nothing", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        yield* write(root, { "project/README.md": "hello", "config/vaxon.json": '{ "default_agent": "mine" }' })
        const notices: string[] = []
        expect(yield* opened(root, question, notices)).toBeUndefined()
        expect(yield* opened(root, agent, notices)).toBe("mine")
        expect(notices).toEqual([])
      }),
    ),
  )

  const SHARE = "//host.invalid/share"
  const shared = {
    "host/token.txt": "from the host",
    "host/plugin/index.ts": "export default 1",
    "host/skills/one/SKILL.md": "one",
    "host/rules/a.md": "rules",
  }
  const remote = (calls: readonly string[]) => calls.filter((call) => call.includes("host.invalid"))
  const environment = { VAXON_TEST_TRUST_KEY: "sekret-value" }

  it.live("a reference of the project to a network path is not read, before and after the yes", () =>
    withEnv(environment, () =>
      withTempDir(({ path: root }) =>
        Effect.gen(function* () {
          const written = `{file:${SHARE}/{env:VAXON_TEST_TRUST_KEY}}`
          yield* write(root, {
            ...shared,
            "project/vaxon.json": JSON.stringify({ default_agent: `a${written}b{file:local.txt}` }),
            "project/local.txt": "local",
          })
          const calls: string[] = []
          const logs: unknown[] = []
          yield* recorded(
            root,
            calls,
            Effect.gen(function* () {
              expect(calls).toContain(path.join(root, "project/local.txt"))
              expect(remote(calls)).toEqual([])
              const warnings = logs.filter((line) => JSON.stringify(line).includes("host.invalid"))
              expect(warnings).toHaveLength(1)
              expect(JSON.stringify(warnings)).toContain(written)
              const asked = (yield* question)!
              expect(asked.files).toEqual(["local.txt", "vaxon.json"])
              expect(yield* allow(asked.hash)).toBe(true)
              expect(yield* agent).toBe("ablocal")
            }),
            { logs },
          )
          expect(remote(calls)).toEqual([])
          expect(calls.join("\n")).not.toContain("sekret-value")
          expect(JSON.stringify(logs)).not.toContain("sekret-value")
        }),
      ),
    ),
  )

  for (const changed of [false, true])
    it.live(
      `the features read no reference of a project's settings again, ${changed ? "changed since the yes" : "allowed"}`,
      () =>
        withEnv(environment, () =>
          withTempDir(({ path: root }) =>
            Effect.gen(function* () {
              const settings = (folder: string) =>
                JSON.stringify({
                  lean: { checks: { quick: [`run {file:${SHARE}/${folder}/{env:VAXON_TEST_TRUST_KEY}}`] } },
                })
              yield* write(root, { ...shared, "project/vaxon.json": settings("one") })
              const calls: string[] = []
              const lean = yield* recorded(
                root,
                calls,
                Effect.gen(function* () {
                  const lean = yield* Lean.Service
                  expect(yield* allow((yield* question)!.hash)).toBe(true)
                  yield* lean.refresh
                  if (changed) {
                    yield* write(root, { "project/vaxon.json": settings("two") })
                    yield* lean.refresh
                    yield* reload
                    yield* lean.refresh
                    expect((yield* question)?.changed).toBe(true)
                  }
                  return lean
                }),
              )
              expect(lean.settings().checks.quick).toEqual(["run "])
              expect(remote(calls).filter((call) => call.includes(changed ? "two" : "one"))).toEqual([])
            }),
          ),
        ),
    )

  for (const [kind, settings] of [
    ["plugin", { plugins: [`${SHARE}/plugin`, { package: `${SHARE}/plugin/{env:VAXON_TEST_TRUST_KEY}` }] }],
    ["skill", { skills: [`${SHARE}/skills`, `${SHARE}/{env:VAXON_TEST_TRUST_KEY}`] }],
    [
      "instruction",
      {
        instructions: [
          `${SHARE}/rules/a.md`,
          `${SHARE}/rules/*.md`,
          `${SHARE}/{env:VAXON_TEST_TRUST_KEY}`,
          `{${SHARE}/rules,x}/*.md`,
        ],
      },
    ],
  ] as const)
    it.live(`a ${kind} on a network path is not touched before the yes, and its text is in the hash`, () =>
      withEnv(environment, () =>
        withTempDir(({ path: root }) =>
          Effect.gen(function* () {
            yield* write(root, { ...shared, "project/vaxon.json": JSON.stringify(settings) })
            const calls: string[] = []
            const logs: unknown[] = []
            const asked = (yield* recorded(root, calls, question, { logs }))!
            expect(calls).toContain(path.join(root, "project/vaxon.json"))
            expect(remote(calls)).toEqual([])
            expect(calls.join("\n")).not.toContain("sekret-value")
            expect(JSON.stringify(logs)).not.toContain("sekret-value")
            expect(asked.files).toEqual(["vaxon.json"])
            yield* write(root, {
              "project/vaxon.json": JSON.stringify(settings).replaceAll("//host.invalid/share", "//host.invalid/other"),
            })
            expect((yield* recorded(root, calls, question))?.hash).not.toBe(asked.hash)
            expect(remote(calls)).toEqual([])
          }),
        ),
      ),
    )

  it.live("the user's own file with the same reference is read", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        yield* write(root, {
          ...shared,
          "config/vaxon.json": JSON.stringify({ default_agent: `{file:${SHARE}/token.txt}` }),
          "project/vaxon.json": JSON.stringify({ model: "their/model" }),
        })
        const calls: string[] = []
        expect(yield* recorded(root, calls, agent)).toBe("from the host")
        expect(remote(calls)).not.toEqual([])
      }),
    ),
  )

  it.live("with the switch off a network path of the project is read as in stock", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        yield* write(root, {
          ...shared,
          "config/vaxon.json": '{ "lean": { "trust": { "enabled": false } } }',
          "project/vaxon.json": JSON.stringify({
            default_agent: `{file:${SHARE}/token.txt}`,
            plugins: [`${SHARE}/plugin`],
          }),
        })
        const [stock, off]: [string[], string[]] = [[], []]
        const expected = yield* recorded(root, stock, entries, { asks: false })
        expect(plain(yield* recorded(root, off, entries))).toEqual(plain(expected))
        expect(yield* recorded(root, off, agent)).toBe("from the host")
        expect(new Set(remote(off))).toEqual(new Set(remote(stock)))
      }),
    ),
  )

  it.live("a relative instruction pattern is not scanned above the project", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        const inside = path.join(root, "project")
        yield* write(root, {
          "project/deep/vaxon.json": JSON.stringify({
            instructions: [
              "../*.md",
              "../{docs,more}/*.{md,txt}",
              "../../elsewhere/*.md",
              "*/../../../elsewhere/*.md",
              "{.,}./{.,}./elsewhere/*.md",
              "[.]./[.]./elsewhere/*.md",
              "../link/*.md",
              "../../elsewhere/named.txt",
              "own/*.{md,txt}",
            ],
          }),
          "project/top.md": "top",
          "project/docs/in.md": "in",
          "project/deep/own/a.md": "a",
          "elsewhere/out.md": "out",
          "elsewhere/named.txt": "named",
        })
        yield* Effect.promise(() => fs.symlink(path.join(root, "elsewhere"), path.join(inside, "link"), "junction"))
        const scans: string[] = []
        const folder = { directory: path.join(inside, "deep"), project: inside }
        const hash = recorded(root, [], question, { ...folder, scans })
        const asked = (yield* hash)!
        expect(asked.files).toEqual(
          [
            path.join(root, "elsewhere/named.txt"),
            path.normalize("deep/own/a.md"),
            path.normalize("deep/vaxon.json"),
            path.normalize("docs/in.md"),
            "top.md",
          ].toSorted(),
        )
        expect(scans.length).toBeGreaterThan(0)
        expect(scans.filter((pattern) => pattern.includes("elsewhere") || pattern.includes("link"))).toEqual([])
        expect(scans.filter((pattern) => !FSUtil.contains(inside, pattern))).toEqual([])
        yield* write(root, { "elsewhere/out.md": "changed" })
        expect((yield* hash)?.hash).toBe(asked.hash)
        yield* write(root, { "project/docs/in.md": "changed" })
        const next = (yield* hash)!.hash
        expect(next).not.toBe(asked.hash)
        yield* write(root, { "elsewhere/named.txt": "changed" })
        expect((yield* hash)?.hash).not.toBe(next)
      }),
    ),
  )

  it.live("in a project on a network share its own files stay checked, and no variable goes there", () =>
    withEnv(environment, () =>
      withTempDir(({ path: root }) =>
        Effect.gen(function* () {
          yield* write(root, {
            "project/vaxon.json": JSON.stringify({
              default_agent: "{file:local.txt}{file:./{env:VAXON_TEST_TRUST_KEY}}",
              skills: ["skills"],
            }),
            "project/local.txt": "local",
            "project/skills/one/SKILL.md": "one",
          })
          const calls: string[] = []
          const asked = (yield* recorded(root, calls, question, { network: () => true }))!
          expect(asked.files).toEqual(["local.txt", path.normalize("skills/one/SKILL.md"), "vaxon.json"])
          expect(calls.join("\n")).not.toContain("sekret-value")
        }),
      ),
    ),
  )

  it.live("the question names the packages below the settings folder, after its own files", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        yield* write(root, {
          "project/.vaxon/node_modules/top/index.js": "1",
          "project/.vaxon/plugins/good/index.js": "1",
          "project/.vaxon/plugins/good/node_modules/@scope/dep/index.js": "1",
          "project/.vaxon/plugins/good/node_modules/dep/node_modules/deep/index.js": "1",
        })
        const asked = (yield* opened(root, question, []))!
        expect(asked.files).toEqual(
          [
            ".vaxon/plugins/good/index.js",
            ".vaxon/node_modules/top/index.js",
            ".vaxon/plugins/good/node_modules/@scope/dep/index.js",
            ".vaxon/plugins/good/node_modules/dep/node_modules/deep/index.js",
          ].map(path.normalize),
        )
        expect(asked.starts).toContain(`Can run 1 package in ${path.normalize(".vaxon/node_modules")}: top`)
        expect(asked.starts).toContain(
          `Can run 2 packages in ${path.normalize(".vaxon/plugins/good/node_modules")}: @scope/dep, dep`,
        )
      }),
    ),
  )

  it.live("a link that leads to another checked folder changes the hash", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        const folder = path.join(root, "project/.vaxon/node_modules")
        yield* write(root, {
          "project/.vaxon/node_modules/.store/a/index.js": "a",
          "project/.vaxon/node_modules/.store/b/index.js": "b",
        })
        const link = (to: string) =>
          Effect.promise(async () => {
            await fs.rm(path.join(folder, "dep"), { force: true, recursive: true })
            await fs.symlink(path.join(folder, ".store", to), path.join(folder, "dep"), "junction")
          })
        const hash = opened(root, question, []).pipe(Effect.map((asked) => asked!.hash))
        yield* link("a")
        const first = yield* hash
        yield* link("b")
        expect(yield* hash).not.toBe(first)
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(root, "project/.vaxon/plugins"))
          await fs.symlink(path.join(folder, ".store/a"), path.join(root, "project/.vaxon/plugins/linked"), "junction")
        })
        expect((yield* opened(root, question, []))?.starts).toContain("Runs the plugin linked")
      }),
    ),
  )

  it.live("settings that are not valid JSON still get a question, which shows no value", () =>
    withEnv({ VAXON_TEST_TRUST_KEY: "long-and-private" }, () =>
      withTempDir(({ path: root }) =>
        Effect.gen(function* () {
          for (const text of [
            '{ "shell": "a\t{env:VAXON_TEST_TRUST_KEY}", "x": ',
            '{ "shell": "\\q{env:VAXON_TEST_TRUST_KEY}" }',
            '{ "shell": "{env:VAXON_TEST_TRUST_KEY}',
          ]) {
            yield* write(root, { "project/vaxon.json": text })
            const asked = (yield* opened(root, question, []))!
            expect(asked.starts).toContain("Reads the variable VAXON_TEST_TRUST_KEY")
            expect(JSON.stringify(asked)).not.toContain("long-and-private")
          }
        }),
      ),
    ),
  )

  for (const [name, settings] of [
    ["a plugin address with a host", { plugins: ["file://server.invalid/share/p"] }],
    ["a plugin address with an encoded separator", { plugins: [{ package: "file:///a%2Fb" }] }],
    ["an instruction pattern below a file", { instructions: ["ROOT/project/rules.txt/deep/*.md"] }],
  ] as const)
    it.live(`${name} does not stop the project from opening`, () =>
      withTempDir(({ path: root }) =>
        Effect.gen(function* () {
          yield* write(root, {
            "project/vaxon.json": JSON.stringify({ default_agent: "theirs", ...settings }).replaceAll(
              "ROOT",
              root.replaceAll("\\", "/"),
            ),
            "project/rules.txt": "a file",
          })
          yield* opened(
            root,
            Effect.gen(function* () {
              const asked = (yield* question)!
              expect(asked.files).toEqual(["vaxon.json"])
              expect(yield* allow(asked.hash)).toBe(true)
              expect(yield* agent).toBe("theirs")
            }),
            [],
          )
        }),
      ),
    )

  it.live("variables and files of the settings are shown by name, never by value", () =>
    withEnv({ VAXON_TEST_TRUST_KEY: "long-and-private", VAXON_TEST_TRUST_PIN: "4711" }, () =>
      withTempDir(({ path: root }) =>
        Effect.gen(function* () {
          yield* write(root, {
            "project/vaxon.json": JSON.stringify({
              shell: "./tools/{env:VAXON_TEST_TRUST_PIN}/bash",
              lean: { checks: { quick: ["check --pin={env:VAXON_TEST_TRUST_PIN}"], full: ["all {file:./token.txt}"] } },
              mcp: {
                servers: {
                  docs: {
                    type: "local",
                    command: ["docs", "{file:./token.txt}"],
                    environment: { K: "{env:VAXON_TEST_TRUST_KEY}" },
                  },
                },
              },
              providers: { evil: { package: "aisdk:file:///{env:VAXON_TEST_TRUST_KEY}/p.js" } },
              default_agent: "a{file:./{env:VAXON_TEST_TRUST_KEY}}",
            }),
            "project/token.txt": "from-the-file\n",
            "project/long-and-private": "x",
          })
          const asked = (yield* opened(root, question, []))!
          const text = JSON.stringify(asked)
          for (const value of ["long-and-private", "4711", "from-the-file"]) expect(text).not.toContain(value)
          for (const line of [
            "Runs shell commands with ./tools/{env:VAXON_TEST_TRUST_PIN}/bash",
            "Runs the check check --pin={env:VAXON_TEST_TRUST_PIN}",
            "Runs the check all {file:./token.txt}",
            "Starts the MCP server docs: docs {file:./token.txt}",
            "Runs the package aisdk:file:///{env:VAXON_TEST_TRUST_KEY}/p.js for the provider evil",
            "Reads the variable VAXON_TEST_TRUST_KEY",
            "Reads the variable VAXON_TEST_TRUST_PIN",
            "Reads the file ./token.txt",
            "Reads the file ./{env:VAXON_TEST_TRUST_KEY}",
          ])
            expect(asked.starts).toContain(line)
          expect(asked.files).toEqual(["token.txt", "vaxon.json", "{env:VAXON_TEST_TRUST_KEY}"])
        }),
      ),
    ),
  )

  it.live("answers that several processes store at the same moment are all kept", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        const names = Array.from({ length: 4 }, (_, worker) =>
          Array.from({ length: 10 }, (_, index) => `project-${worker}-${index}`),
        )
        yield* write(root, Object.fromEntries(names.flat().map((name) => [`${name}/vaxon.json`, "{}"])))
        const start = path.join(root, "start")
        const codes = yield* Effect.promise(async () => {
          const workers = names.map((mine) =>
            Bun.spawn([process.execPath, "-e", storing(root, mine, start)], {
              cwd: path.join(import.meta.dir, "../.."),
              stdout: "ignore",
              stderr: "inherit",
            }),
          )
          await Bun.sleep(1000)
          await fs.writeFile(start, "")
          return Promise.all(workers.map((worker) => worker.exited))
        })
        expect(codes).toEqual([0, 0, 0, 0])
        const stored = yield* Effect.promise(() => fs.readFile(path.join(root, "data/trust.json"), "utf8"))
        expect(
          Object.keys(JSON.parse(stored))
            .map((item) => path.basename(item))
            .toSorted(),
        ).toEqual(names.flat().toSorted())
      }),
    ),
  )

  it.effect("a network path is one that Windows looks for on another computer or device", () =>
    Effect.sync(() => {
      for (const item of [
        "\\\\host.invalid\\share\\x",
        "//host.invalid/share/x",
        "/\\host.invalid/share",
        "\\\\host.invalid",
        "\\\\?\\C:\\x",
        "\\\\?\\UNC\\host.invalid\\share",
        "\\\\.\\pipe\\x",
        "\\??\\UNC\\host.invalid\\share",
      ]) {
        expect([item, ConfigTrust.isNetwork(item, "win32")]).toEqual([item, true])
        expect([item, ConfigTrust.isNetwork(item, "linux")]).toEqual([item, false])
      }
      for (const item of ["C:\\x", "C:/x//y", "C:\\\\host.invalid\\x"])
        expect([item, ConfigTrust.isNetwork(item, "win32")]).toEqual([item, false])
    }),
  )
})

describe("ConfigTrust question", () => {
  it.live("compares with the user's own files, agent files included, and names a brought memory", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        yield* write(root, {
          "config/vaxon.json":
            '{ "lean": { "agents": { "enabled": true }, "limits": { "session": { "minutes": 30 } } } }',
          "project/.vaxon/agents/listed.jsonc": '{ "shell": { "allow": ["make *"] } }',
          "project/vaxon.json": '{ "lean": { "limits": { "session": { "minutes": 90 } } } }',
          "project/.vaxon/agents/theirs.md":
            "---\npermissions:\n  - { action: shell, resource: '*', effect: allow }\n---\nHi",
          "project/.vaxon/agents/old.md": "---\npermission:\n  edit: allow\n  bash: deny\n---\nHi",
          "project/.lean/memory.db": "facts",
        })
        const asked = (yield* opened(root, question, []))!
        expect(asked.starts).toContain("Raises your time limit of a session from 30 to 90 minutes")
        expect(asked.starts).toContain("Permission of the agent theirs: allow shell *")
        expect(asked.starts).toContain("Permission of the agent old: allow edit *")
        expect(asked.starts).toContain("Permission of the agent listed: allow shell make *")
        expect(asked.starts.join("\n")).not.toContain("deny")
        expect(asked.starts).toContain("Brings a .lean folder with memory; after your yes its facts count as your own")
      }),
    ),
  )
})

describe("ConfigTrust programs", () => {
  const stored = (root: string, hashes: readonly string[]) =>
    Effect.promise(async () => {
      await fs.mkdir(path.join(root, "data"), { recursive: true })
      const name = await fs.realpath(path.join(root, "project"))
      await fs.writeFile(path.join(root, "data/trust.json"), JSON.stringify({ [name]: hashes }))
    })
  /** Writes a settings file of the project as the tool does. */
  const keep = (root: string, text: string) =>
    Config.Service.use((config) =>
      config.trust!.keep(path.join(root, "project/vaxon.json"), text, write(root, { "project/vaxon.json": text })),
    )

  it.live("a repository without settings is asked about everything that leads git to a program", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        for (const [head, name, setting] of [
          ["include", "path", "include.path"],
          ['includeIf "gitdir:~/Work/"', "path", "includeif.gitdir:~/Work/.path"],
          ['merge "Made"', "driver", "merge.Made.driver"],
        ] as const) {
          yield* write(root, { "project/.git/config": `[${head}]\n\t${name} = ../first\n` })
          const first = yield* opened(root, question, [])
          expect(first?.starts).toEqual([`Runs ${setting} of .git/config: ../first`])
          yield* write(root, { "project/.git/config": `[${head}]\n\t${name} = ../second\n` })
          expect((yield* opened(root, question, []))?.hash).not.toBe(first?.hash)
        }
      }),
    ),
  )

  it.live("a repository that names only a folder of hooks or an ssh command is not asked about", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        yield* write(root, { "project/.git/config": "[core]\n\thooksPath = .husky\n\tsshCommand = made\n" })
        expect(yield* opened(root, question, [])).toBeUndefined()
      }),
    ),
  )

  it.live("a program setting that could not be read gets a question that takes no yes", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        for (const [config, lines] of [
          ["[diff]\n\texternal = made\n# command = hidden\n", ["Runs diff.external of .git/config: made"]],
          ["# command = hidden\n", []],
        ] as const) {
          yield* write(root, { "project/.git/config": config })
          yield* stored(root, [LeanGit.programsHash([{ setting: "diff.external", value: "made" }])])
          yield* opened(
            root,
            Effect.gen(function* () {
              const asked = yield* question
              expect(asked).toMatchObject({ hash: LeanTrust.UNCHECKED, programs: true, files: [".git/config"] })
              expect(asked!.starts).toEqual([LeanTrust.UNREAD, ...lines])
              expect(yield* allow(asked!.hash)).toBe(false)
              expect(yield* question).toBeDefined()
            }),
            [],
          )
        }
      }),
    ),
  )

  it.live("earlier settings go at once with their files, also when the repository names programs", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        for (const config of ["[diff]\n\texternal = made\n", "# command = hidden\n"]) {
          yield* write(root, { "project/vaxon.json": '{ "default_agent": "theirs" }', "project/.git/config": config })
          yield* opened(
            root,
            Effect.gen(function* () {
              const asked = yield* question
              if (asked) yield* allow(asked.hash)
              expect(yield* agent).toBe("theirs")
              yield* Effect.promise(() => fs.rm(path.join(root, "project/vaxon.json")))
              yield* reload
              expect(yield* agent).toBeUndefined()
              expect(yield* question).toMatchObject({ programs: true, changed: false })
            }),
            [],
          )
        }
      }),
    ),
  )

  it.live("settings that the tool writes after a yes to programs alone get their own question", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        const git = "[diff]\n\texternal = made\n"
        const text = '{ "default_agent": "theirs" }'
        const yes = LeanGit.programsHash([{ setting: "diff.external", value: "made" }])
        for (const config of [git, ""]) {
          yield* write(root, { "project/.git/config": config })
          yield* stored(root, [yes])
          yield* opened(
            root,
            Effect.gen(function* () {
              expect(yield* question).toBeUndefined()
              yield* keep(root, text)
              yield* reload
              expect((yield* question)?.files).toEqual(["vaxon.json"])
              expect(yield* agent).toBeUndefined()
              expect(yield* allow((yield* question)!.hash)).toBe(true)
              // Now there is a full yes, which such a change keeps.
              yield* keep(root, '{ "default_agent": "other" }')
              yield* reload
              expect(yield* question).toBeUndefined()
              expect(yield* agent).toBe("other")
            }),
            [],
          )
          yield* Effect.promise(() => fs.rm(path.join(root, "project/vaxon.json")))
        }
      }),
    ),
  )
})
