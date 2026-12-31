`mapLimit(items, limit, work)` in `src/pool.js` is meant to run `work(item, index)` for every item with at most `limit` running at once. It loses results and keeps starting work after a failure. Fix it.

It resolves with the results in the order of the items. A new item starts as soon as a slot is free, not when a whole group is done. After the first failure no new item starts, and the promise rejects with that first error only after the work already running has finished. A `work` that throws synchronously counts as a failure. A `limit` that is not a positive integer is a `RangeError`.
