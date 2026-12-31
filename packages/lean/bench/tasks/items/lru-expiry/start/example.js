import assert from "node:assert/strict"
import { createCache } from "./src/cache.js"

const clock = { at: 0 }
const cache = createCache({ limit: 3, ttlMs: 20, now: () => clock.at })
cache.set("k", 7)
clock.at = 20
assert.equal(cache.has("k"), false, "an entry is gone at exactly its age")
