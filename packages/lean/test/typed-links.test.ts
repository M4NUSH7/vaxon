import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, readdir, symlink } from "node:fs/promises"
import path from "node:path"
import { TextareaRenderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"
import { LeanTyped } from "../src/typed"

const open: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

const markdown = "---\ndescription: Plain\nmode: all\n---\nYou are plain."
const loose = '{ "mode": "all", "tools": ["write", "edit", "cd"] }'
const REFUSED = /Permission denied: edit|no agent may change them/
const write = (file: string) => ({ name: "write", input: { path: file, content: "text" } })
const cd = (file: string) => ({ name: "cd", input: { path: file } })

/** Starts the tool, puts the links in its project and returns what the agent is told after each call. */
async function start(agent: string, lean: unknown, links: Readonly<Record<string, string>>) {
  const provider = FakeProvider.start()
  open.push(provider.stop)
  const tool = await TestTool.start({
    files: {
      ".vaxon/agents/plain.md": markdown,
      ".vaxon/agents/loose.jsonc": loose,
      ".lean/sessions/kept.jsonl": "kept",
      "docs/kept.txt": "kept",
    },
    settings: {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: provider.settings(["test-model"], ["test-decision"]) },
      experimental: { machines: true },
      ...(lean === undefined ? {} : { lean }),
    },
  })
  open.push(tool.stop)
  for (const [link, target] of Object.entries(links)) {
    const from = path.join(tool.project, link)
    await mkdir(path.dirname(from), { recursive: true })
    // Windows makes a junction without special rights, and one needs a full path.
    await symlink(process.platform === "win32" ? path.resolve(path.dirname(from), target) : target, from, "junction")
  }
  const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
  const end = Date.now() + 20_000
  while (!(await tool.api("GET", `/api/agent?${at}`)).data.some((item: { id: string }) => item.id === agent)) {
    if (Date.now() > end) throw new Error(`There is no agent ${agent}`)
    await Bun.sleep(100)
  }
  const calls = async (list: readonly { readonly name: string; readonly input: unknown }[]) => {
    provider.script([...list.map((call) => ({ tools: [call] })), { text: "done" }])
    const model = { providerID: "test", id: "test-model" }
    await tool.prompt(await tool.createSession({ title: "Links", agent, model }), "go")
    const work = provider.requests.filter((request) => request.kind === "work").at(-1)!
    return (work.body.messages ?? [])
      .filter((message) => message.role === "tool")
      .map((message) => FakeProvider.textOf(message.content))
  }
  return { calls, project: tool.project, has: (file: string) => existsSync(path.join(tool.project, file)) }
}

for (const [name, agent, lean] of [
  ["a .jsonc agent", "loose", { agents: { enabled: true } }],
  ["a Markdown agent while the log is on", "plain", { log: { enabled: true } }],
] as const)
  test(`${name} cannot write below .lean through a link, and other links still work`, async () => {
    const { calls, has, project } = await start(agent, lean, {
      notes: ".lean",
      again: "notes",
      "docs/deep": "../.lean/sessions",
      other: "docs",
      // Only a link to a file can be written through before its target is there.
      ...(process.platform === "win32" ? {} : { "new.jsonl": ".lean/sessions/new.jsonl" }),
    })
    const refused = [
      write("notes/sessions/a.jsonl"),
      write("notes/not/there/yet.jsonl"),
      write(`${project}/notes/b.jsonl`),
      write("again/sessions/c.jsonl"),
      write("docs/deep/d.jsonl"),
      { name: "edit", input: { path: "notes/sessions/kept.jsonl", oldString: "kept", newString: "changed" } },
      cd("notes"),
      cd("docs/deep"),
      ...(process.platform === "win32" ? [] : [write("new.jsonl")]),
    ]
    const told = await calls([...refused, write("other/free.txt"), write("made/free.txt")])
    for (const answer of told.slice(0, refused.length)) expect(answer).toMatch(REFUSED)
    expect(await Bun.file(path.join(project, ".lean/sessions/kept.jsonl")).text()).toBe("kept")
    const found = (await readdir(path.join(project, ".lean"), { recursive: true })).map((file) => path.basename(file))
    for (const file of ["a.jsonl", "b.jsonl", "c.jsonl", "d.jsonl", "new.jsonl", "yet.jsonl"])
      expect(found).not.toContain(file)
    expect(["docs/free.txt", "made/free.txt"].filter(has)).toEqual(["docs/free.txt", "made/free.txt"])
  })

test("links that lead in a circle stop nothing else", async () => {
  const { calls, has } = await start("loose", { agents: { enabled: true } }, { one: "two", two: "one" })
  // The system refuses such a path itself, and the engine ends the turn there.
  await calls([cd("one/a")])
  expect((await calls([write("free.txt")])).at(-1)).toContain("Created file successfully: free.txt")
  expect(has("free.txt")).toBe(true)
})

test("with every switch off a link to .lean is a link like any other", async () => {
  const { calls, has } = await start("plain", undefined, { notes: ".lean" })
  await calls([write("notes/a.txt")])
  expect(has(".lean/a.txt")).toBe(true)
})

/** A real prompt box; `type` sends one key at a time as a person does. */
async function box() {
  const setup = await createTestRenderer({ width: 60, height: 8 })
  open.push(() => setup.renderer.destroy())
  const area = new TextareaRenderable(setup.renderer, { width: 50, height: 6 })
  setup.renderer.root.add(area)
  LeanTyped.follow(area)
  area.focus()
  const type = async (text: string) => {
    for (const key of text) {
      await setup.mockInput.typeText(key)
      await Bun.sleep(1)
    }
  }
  /** Selects the last place of this text, by columns as the box counts them. */
  const select = (text: string) => {
    const start = Bun.stringWidth(area.plainText.slice(0, area.plainText.lastIndexOf(text)).replaceAll("\n", "."))
    area.setSelection(start, start + Bun.stringWidth(text.replaceAll("\n", ".")))
    expect(area.getSelectedText()).toBe(text)
  }
  const paste = (text: string) => {
    area.insertText(text)
    LeanTyped.pasted(area)
  }
  return { area, type, select, paste, typed: () => LeanTyped.text(area) }
}

test("a paste over everything that was typed leaves nothing typed", async () => {
  const { area, type, paste, typed } = await box()
  await type("I like dogs")
  expect(typed()).toBe("I like dogs")
  area.selectAll()
  paste("I like cats and hate dogs")
  expect(area.plainText).toBe("I like cats and hate dogs")
  expect(typed()).toBeUndefined()
  await type(" ok")
  expect(typed()).toBe("[pasted] ok")
})

test("a paste over a part is pasted as a whole, also when it is the same text", async () => {
  const { area, type, select, paste, typed } = await box()
  await type("I like dogs a lot")
  select("dogs")
  paste("dogs and logs")
  expect(typed()).toBe("I like [pasted] a lot")
  select("a lot")
  paste("a lot")
  expect(area.plainText).toBe("I like dogs and logs a lot")
  // The space between the two was typed.
  expect(typed()).toBe("I like [pasted] [pasted]")
})

test("the place of a paste is right after wide characters and new lines", async () => {
  const { area, type, select, paste, typed } = await box()
  await type("日本 one")
  area.newLine()
  await type("two dogs end")
  select("dogs")
  paste("dogs 日本 dogs")
  expect(area.plainText).toBe("日本 one\ntwo dogs 日本 dogs end")
  expect(typed()).toBe("日本 one\ntwo [pasted] end")
})

test("pasted text does not become typed when the same typed words next to it are replaced", async () => {
  const { area, type, paste, typed } = await box()
  await type("no ")
  paste("no ")
  expect(typed()).toBe("no [pasted] ")
  area.setSelection(0, 3)
  paste("yes ")
  expect(area.plainText).toBe("yes no ")
  expect(typed()).toBeUndefined()
})

test("text filled in over a selection is filled in as a whole", async () => {
  const { area, type, select, typed } = await box()
  await type("read src now")
  select("src")
  area.insertText("src/main.rs")
  expect(typed()).toBe("read [filled in] now")
})
