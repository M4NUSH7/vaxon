import assert from "node:assert/strict"
import { mapLimit } from "./src/pool.js"

const work = async (ms) => {
  await new Promise((done) => setTimeout(done, ms))
  return ms
}
assert.deepEqual(await mapLimit([30, 1], 2, work), [30, 1], "results are in the order of the items")
