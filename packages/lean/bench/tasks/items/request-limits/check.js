import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const clock = { at: 0 }
const options = (capacity = 2, perSecond = 2) => ({ capacity, perSecond, now: () => clock.at })
const bucket = async (...args) => (await load("src/bucket.js")).createBucket(options(...args))

await check({
  "refills in fractions and stops at the capacity": async () => {
    clock.at = 0
    const b = await bucket()
    assert.deepEqual([b.take(2).ok, b.take().retryMs], [true, 500])
    clock.at = 250
    assert.equal(b.take().retryMs, 250)
    clock.at = 500
    assert.equal(b.take().ok, true)
    clock.at = 60_000
    assert.deepEqual([b.take(2).ok, b.take().ok], [true, false])
  },
  "a refused take spends nothing": async () => {
    clock.at = 0
    const b = await bucket(3, 1)
    b.take(2)
    assert.equal(b.take(2).ok, false)
    assert.equal(b.take(1).ok, true)
    assert.equal(b.take(4).retryMs, Infinity)
  },
  "a clock going backwards adds nothing": async () => {
    clock.at = 10_000
    const b = await bucket(1, 1)
    b.take()
    clock.at = 0
    assert.equal(b.take().ok, false)
    clock.at = 10_500
    assert.equal(b.take().retryMs, 500)
  },
  "clients, paths and seconds": async () => {
    clock.at = 0
    const handle = (await load("src/middleware.js")).limit(options(5, 2))
    assert.equal(handle({ ip: "a", path: "/export" }).status, 200)
    assert.deepEqual(handle({ ip: "a", path: "/x" }), { status: 429, retryAfter: 1 })
    assert.equal(handle({ ip: "a", path: "/health" }).status, 200)
    assert.equal(handle({ ip: "b", path: "/x" }).status, 200)
    assert.equal(handle({ ip: "a", apiKey: "a", path: "/x" }).status, 200)
    assert.deepEqual(handle({ ip: "a", path: "/export" }), { status: 429, retryAfter: 3 })
  },
})
