// Writes the reference of the equality test from the source tree of the unchanged, unrenamed engine.
// Usage: bun test/fixture/record.ts <folder of that tree> [output file]
import { isDeepStrictEqual } from "node:util"
import path from "node:path"
import { MODES, record } from "./scenarios"

const [folder, output = path.join(import.meta.dir, `stock-requests.${process.platform}.json`)] = process.argv.slice(2)
if (!folder) throw new Error("Usage: bun test/fixture/record.ts <folder of the unchanged source tree> [output file]")
const stock = { folder: path.resolve(folder), variables: "OPENCODE_", name: "opencode" }

const both = async () =>
  Object.fromEntries(
    await Promise.all(
      (Object.keys(MODES) as (keyof typeof MODES)[]).map(async (mode) => [mode, await record(mode, undefined, stock)]),
    ),
  )
const recordings = await both()
if (!isDeepStrictEqual(recordings, await both())) throw new Error("Two recordings differ, so nothing was written.")
await Bun.write(output, `${JSON.stringify(recordings, null, 2)}\n`)
console.log(`Two equal recordings, written to ${output}`)
