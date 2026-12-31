import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { CONSEQUENCES, expected, OPEN, RENAMES, requests, type Reference } from "./fixture/differences"
import { MODES, record } from "./fixture/scenarios"

// Recorded from the unrenamed engine on Windows, with one test provider and five scenarios: a plain turn, its title, a
// tool call, a subagent and a compaction. Nothing beyond that is claimed. Tool descriptions differ by system, so each
// one needs its own recording.
const file = path.join(import.meta.dir, `fixture/stock-requests.${process.platform}.json`)
const reference = async () => (await Bun.file(file).json()) as Reference
const modes = Object.keys(MODES) as (keyof typeof MODES)[]

for (const mode of modes) {
  test.skipIf(!existsSync(file))(
    `with every switch off each request of five scenarios is equal to stock on Windows with one test provider, apart from the renames and their accepted consequences (${mode} tool mode)`,
    async () => {
      const stock = (await reference())[mode]
      expect(requests(await record(mode))).toEqual(expected(stock).scenarios)
    },
  )
}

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
