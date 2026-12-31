import assert from "node:assert/strict"
import { retry } from "./src/retry.js"

const seen = []
const work = async (attempt) => {
  seen.push(attempt)
  if (seen.length < 2) throw new Error("busy")
  return "done"
}
assert.equal(await retry(work, { attempts: 3, baseMs: 5, maxMs: 50, sleep: async () => {} }), "done")
assert.deepEqual(seen, [1, 2], "the first try is number 1")
