import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { CONSEQUENCES, expected, OPEN, RENAMES, requests, type Reference } from "./fixture/differences"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"
import { MODES, record } from "./fixture/scenarios"

// Recorded from the unrenamed engine on Windows, with one test provider and five scenarios: a plain turn, its title, a
// tool call, a subagent and a compaction. Nothing beyond that is claimed. Tool descriptions differ by system, so each
// one needs its own recording.
const file = path.join(import.meta.dir, `fixture/stock-requests.${process.platform}.json`)
const reference = async () => (await Bun.file(file).json()) as Reference
const modes = Object.keys(MODES) as (keyof typeof MODES)[]

// A Windows PC has either of two PowerShells, and the shell tool names the one it found.
const SHELL = /(?<=Commands run on Windows using )(?:pwsh|powershell)(?=\. )/g
const unnamed = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value), (_, text) => (typeof text === "string" ? text.replace(SHELL, "<shell>") : text))

/** The present year as the tool sees it: the test runner itself keeps to UTC. */
const present = () => Number(Bun.spawnSync([process.execPath, "-p", "new Date().getFullYear()"]).stdout.toString())

/** The search tool names the present year, so that one sentence of the recording gets it too. */
const dated = (value: unknown, year: number): unknown =>
  JSON.parse(JSON.stringify(value), (_, text) =>
    typeof text === "string" ? text.replaceAll("The current year is 2026.", `The current year is ${year}.`) : text,
  )

for (const mode of modes) {
  test.skipIf(!existsSync(file))(
    `with every switch off each request of five scenarios is equal to stock on Windows with one test provider, apart from the renames and their accepted consequences (${mode} tool mode)`,
    async () => {
      const stock = (await reference())[mode]
      expect(unnamed(requests(await record(mode)))).toEqual(unnamed(dated(expected(stock).scenarios, present())))
    },
  )
}

test("the recording gets the present year in the sentence of the search tool and nowhere else", () => {
  const text = (year: number) => `The current year is ${year}. Use this year.`
  const recorded = dated([text(2026), "Released in 2026."], 2031)
  expect(recorded).toEqual([text(2031), "Released in 2026."])
  for (const other of [text(2026), text(2030), text(2031).replace("current", "present")])
    expect([other, "Released in 2026."]).not.toEqual(recorded)
})

test("two machines whose shells differ only by name compare as equal", () => {
  const sent = (shell: string) => ({
    tools: [{ description: `Execute a shell command. Commands run on Windows using ${shell}. Quote file paths.` }],
  })
  expect(unnamed(sent("pwsh"))).toEqual(unnamed(sent("powershell")))
})

test("every other difference beside the name of the shell stays", () => {
  const base = "Commands run on Windows using powershell. Quote file paths."
  for (const other of [
    "Commands run on Linux using pwsh. Quote file paths.",
    "Commands run on Windows using pwsh. Quote all paths.",
    "Commands run on Windows with pwsh. Quote file paths.",
    "Commands run on Windows using pwsh 7. Quote file paths.",
    "Commands run on Windows using . Quote file paths.",
    "Quote file paths.",
  ])
    expect(unnamed(other)).not.toEqual(unnamed(base))
  expect(unnamed("Start powershell first.")).not.toEqual(unnamed("Start pwsh first."))
})

// Every recording above runs with `trust.enabled` off, as the test tool sets it.
test("with trust off a project's settings reach the model at once, and a yes gives the very same request", async () => {
  const first = async (enabled: boolean) => {
    const provider = FakeProvider.start()
    const tool = await TestTool.start({
      trust: true,
      settings: {
        model: "test/test-model",
        providers: { test: provider.settings() },
        lean: { trust: { enabled } },
      },
      files: { "vaxon.json": '{ "instructions": ["rules.txt"] }', "rules.txt": "Answer in rhymes." },
    })
    try {
      const send = async () => {
        const seen = provider.requests.length
        provider.script([{ text: "Hello there" }])
        await tool.prompt(await tool.createSession({ title: "Same" }), "hello")
        return JSON.stringify(provider.requests[seen]!.body)
          .replaceAll(tool.home, "<home>")
          .replaceAll(JSON.stringify(tool.home).slice(1, -1), "<home>")
          .replace(/ses_\w+/g, "<session>")
      }
      if (!enabled) return { after: await send() }
      const before = await send()
      const rpc = async (method: string, input: unknown = {}) =>
        (await tool.api("POST", `/api/rpc/vaxon.lean/${method}`, { input })).output
      expect(await rpc("allow", { hash: (await rpc("settings")).question.hash })).toEqual({ allowed: true })
      for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(100)) {
        const after = await send()
        if (after !== before) return { before, after }
      }
      throw new Error("The yes changed no request")
    } finally {
      await tool.stop()
      provider.stop()
    }
  }
  const [off, on] = await Promise.all([first(false), first(true)])
  expect(off.after).toContain("Answer in rhymes.")
  expect(on.before).not.toContain("Answer in rhymes.")
  expect(on.after).toBe(off.after)
})

test("no difference is open", () => {
  expect(OPEN).toEqual([])
})

test.skipIf(!existsSync(file))("the limits named above are those of the recording", async () => {
  const stock = await reference()
  // The title is recorded with the turn it belongs to.
  for (const mode of modes)
    expect(Object.keys(stock[mode].scenarios)).toEqual([
      "plain turn and title",
      "tool call",
      "subagent",
      "compaction and the turn after it",
    ])
})

test.skipIf(!existsSync(file))("each rename and each accepted consequence is needed", async () => {
  const stock = await reference()
  const used = new Set(modes.flatMap((mode) => [...expected(stock[mode]).used]))
  expect([...RENAMES, ...CONSEQUENCES].filter((entry) => !used.has(entry))).toEqual([])
})
