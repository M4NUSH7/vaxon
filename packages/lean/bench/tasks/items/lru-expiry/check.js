import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const make = async (limit = 2) => {
  const { createCache } = await load("src/cache.js")
  const clock = { at: 0 }
  return { clock, cache: createCache({ limit, ttlMs: 100, now: () => clock.at }) }
}

await check({
  "a read makes an entry recent": async () => {
    const { cache } = await make()
    cache.set("a", 1)
    cache.set("b", 2)
    cache.get("a")
    cache.set("c", 3)
    assert.deepEqual([cache.get("a"), cache.get("b"), cache.get("c")], [1, undefined, 3])
  },
  "writing an existing key evicts nothing": async () => {
    const { cache } = await make()
    cache.set("a", 1)
    cache.set("b", 2)
    cache.set("b", 3)
    assert.equal(cache.get("a"), 1)
  },
  "an entry is gone at its age, and reads do not extend it": async () => {
    const { cache, clock } = await make()
    cache.set("a", 1)
    clock.at = 99
    assert.equal(cache.get("a"), 1)
    clock.at = 100
    assert.equal(cache.get("a"), undefined)
    assert.equal(cache.has("a"), false)
    assert.equal(cache.size(), 0)
  },
  "expired entries go before live ones": async () => {
    const { cache, clock } = await make()
    cache.set("a", 1)
    clock.at = 50
    cache.set("b", 2)
    clock.at = 60
    cache.get("a")
    clock.at = 120
    cache.set("c", 3)
    assert.deepEqual([cache.get("b"), cache.get("c")], [2, 3])
  },
  "has leaves the order alone": async () => {
    const { cache } = await make()
    cache.set("a", 1)
    cache.set("b", 2)
    cache.has("a")
    cache.set("c", 3)
    assert.equal(cache.get("a"), undefined)
  },
})
