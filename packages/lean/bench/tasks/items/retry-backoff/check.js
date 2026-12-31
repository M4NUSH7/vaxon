import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const run = async (options, work) => {
  const { retry } = await load("src/retry.js")
  const waits = []
  const tries = []
  const promise = retry(
    async (attempt) => {
      tries.push(attempt)
      return work(attempt)
    },
    { attempts: 4, baseMs: 100, maxMs: 300, sleep: async (ms) => void waits.push(ms), ...options },
  )
  return { promise, waits, tries }
}
const fail = (attempt) => {
  throw new Error(`try ${attempt}`)
}

await check({
  "doubles up to the cap and throws the last error": async () => {
    const got = await run({}, fail)
    await assert.rejects(got.promise, /try 4/)
    assert.deepEqual([got.tries, got.waits], [[1, 2, 3, 4], [100, 200, 300]])
  },
  "stops at the first success": async () => {
    const got = await run({}, (n) => (n < 3 ? fail(n) : "ok"))
    assert.equal(await got.promise, "ok")
    assert.deepEqual(got.waits, [100, 200])
  },
  "an error not worth retrying is thrown at once": async () => {
    const got = await run({ shouldRetry: () => false }, fail)
    await assert.rejects(got.promise, /try 1/)
    assert.deepEqual(got.waits, [])
  },
  "an aborted signal starts nothing": async () => {
    const got = await run({ signal: AbortSignal.abort(new Error("stop")) }, fail)
    await assert.rejects(got.promise, /stop/)
    assert.deepEqual(got.tries, [])
  },
  "an abort ends a wait that never ends": async () => {
    const controller = new AbortController()
    const got = await run(
      { signal: controller.signal, sleep: () => new Promise(() => queueMicrotask(() => controller.abort(new Error("stop")))) },
      fail,
    )
    await assert.rejects(got.promise, /stop/)
    assert.deepEqual(got.tries, [1])
  },
})
