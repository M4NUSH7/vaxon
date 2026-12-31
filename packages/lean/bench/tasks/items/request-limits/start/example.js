import assert from "node:assert/strict"
import { createBucket } from "./src/bucket.js"

const bucket = createBucket({ capacity: 4, perSecond: 4, now: () => 0 })
assert.equal(bucket.take(4).ok, true, "a new bucket is full")
assert.deepEqual(bucket.take(2), { ok: false, retryMs: 500 })
