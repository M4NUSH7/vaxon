import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

// Loaded inside a case, before its first tick: how long an import takes must not count.
const lib = () => load("src/pool.js")
const tick = () => new Promise((done) => setImmediate(done))
const gates = () => {
  const open = []
  const started = []
  const work = (item) => {
    started.push(item)
    return new Promise((resolve, reject) => (open[item] = { resolve, reject }))
  }
  return { open, started, work }
}

await check({
  "results keep the order of the items": async () => {
    const { mapLimit } = await lib()
    const g = gates()
    const all = mapLimit([0, 1], 2, g.work)
    await tick()
    g.open[1].resolve("b")
    await tick()
    g.open[0].resolve("a")
    assert.deepEqual(await all, ["a", "b"])
  },
  "a free slot is filled at once": async () => {
    const { mapLimit } = await lib()
    const g = gates()
    mapLimit([0, 1, 2], 2, g.work).catch(() => {})
    await tick()
    g.open[1].resolve()
    await tick()
    assert.deepEqual(g.started, [0, 1, 2])
  },
  "a failure starts nothing new and waits for the running work": async () => {
    const { mapLimit } = await lib()
    const g = gates()
    let settled = false
    const all = mapLimit([0, 1, 2], 2, g.work)
    all.catch(() => (settled = true))
    await tick()
    g.open[0].reject(new Error("first"))
    await tick()
    assert.equal(settled, false)
    g.open[1].reject(new Error("second"))
    await assert.rejects(all, /first/)
    assert.deepEqual(g.started, [0, 1])
  },
  "a synchronous throw is a failure": async () => {
    const { mapLimit } = await lib()
    let calls = 0
    await assert.rejects(
      mapLimit([1, 2, 3], 1, () => {
        calls++
        throw new Error("now")
      }),
      /now/,
    )
    assert.equal(calls, 1)
  },
  "bad limits are refused": async () => {
    const { mapLimit } = await lib()
    for (const limit of [0, -1, 1.5]) await assert.rejects(mapLimit([1], limit, async () => 1), RangeError)
    assert.deepEqual(await mapLimit([], 3, async () => 1), [])
  },
})
