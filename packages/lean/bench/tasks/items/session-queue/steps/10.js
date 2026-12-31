import assert from "node:assert/strict"
import { backoff } from "./src/backoff.js"
import { createQueue } from "./src/queue.js"
import { restore, save } from "./src/snapshot.js"

const queue = createQueue({ now: () => 0 })
const id = queue.add("mail")
assert.deepEqual(queue.take(), { id, payload: "mail", attempt: 1 })

const draft = queue.add("draft")
const urgent = queue.add("report", { priority: 2 })
const note = queue.add("note")
assert.deepEqual([queue.take().id, queue.take().id, queue.take().id], [urgent, draft, note])

const clock = { at: 0 }
const delayed = createQueue({ now: () => clock.at })
const later = delayed.add("later", { delayMs: 50 })
assert.equal(delayed.take(), undefined)
clock.at = 50
assert.deepEqual(delayed.take(), { id: later, payload: "later", attempt: 1 })

clock.at = 0
const retried = createQueue({ now: () => clock.at })
const first = retried.add("first", { priority: 2 })
retried.add("second", { priority: 2 })
assert.equal(retried.take().id, first)
retried.fail(first, "again")
clock.at = 1000
assert.deepEqual(retried.take(), { id: first, payload: "first", attempt: 2 })
assert.deepEqual([1, 4, 9].map(backoff), [1000, 8000, 60000])

clock.at = 0
const dying = createQueue({ now: () => clock.at })
const job = dying.add("job", { attempts: 2 })
dying.take()
dying.fail(job, "one")
clock.at = 1000
dying.take()
dying.fail(job, "two")
assert.deepEqual(dying.dead(), [{ id: job, payload: "job", reason: "two" }])
dying.revive(job)
assert.deepEqual(dying.take(), { id: job, payload: "job", attempt: 1 })

clock.at = 0
const leased = createQueue({ now: () => clock.at, leaseMs: 200 })
const held = leased.add("held", { attempts: 2 })
leased.take()
clock.at = 200
const again = leased.take()
clock.at = 400
assert.equal(again.attempt, 2)
assert.deepEqual(leased.dead(), [{ id: held, payload: "held", reason: "lease expired" }])

clock.at = 0
const keyed = createQueue({ now: () => clock.at })
const firstKey = keyed.add("first", { key: "account-7" })
assert.equal(keyed.add("duplicate", { key: "account-7" }), firstKey)
keyed.take()
keyed.ack(firstKey)
assert.equal(keyed.add("next", { key: "account-7" }), firstKey + 1)

clock.at = 0
const grouped = createQueue({ now: () => clock.at })
const g1 = grouped.add("g1", { group: "sync" })
const g2 = grouped.add("g2", { group: "sync" })
const other = grouped.add("other")
assert.deepEqual([grouped.take().id, grouped.take().id], [g1, other])
grouped.ack(g1)
assert.equal(grouped.take().id, g2)

clock.at = 0
const counted = createQueue({ now: () => clock.at })
const doomed = counted.add("doomed", { attempts: 1 })
counted.add("done")
counted.add("later", { delayMs: 300 })
counted.take()
counted.fail(doomed, "gone")
counted.take()
counted.add("fresh")
assert.deepEqual(counted.stats(), { waiting: 1, delayed: 1, taken: 1, dead: 1 })
clock.at = 300
assert.deepEqual(counted.stats(), { waiting: 2, delayed: 0, taken: 1, dead: 1 })

clock.at = 0
const original = createQueue({ now: () => clock.at })
const firstJob = original.add("first", { key: "k1" })
original.add("second", { delayMs: 100 })
const copy = restore(save(original), { now: () => clock.at })
assert.equal(copy.add("other", { key: "k1" }), firstJob)
const taken = copy.take()
copy.ack(taken.id)
clock.at = 100
assert.deepEqual([taken, copy.take().payload, copy.add("third")], [
  { id: firstJob, payload: "first", attempt: 1 },
  "second",
  3,
])
