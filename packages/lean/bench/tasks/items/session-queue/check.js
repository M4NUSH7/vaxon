import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const clock = { at: 0 }
const now = () => clock.at
const make = async (leaseMs) => {
  clock.at = 0
  return (await load("src/queue.js")).createQueue({ now, leaseMs })
}
const drain = (q) => {
  const seen = []
  for (let job = q.take(); job; job = q.take()) seen.push(job.payload)
  return seen
}

await check({
  "1 take and ack": async () => {
    const q = await make()
    assert.equal(q.add("a"), 1)
    assert.throws(() => q.ack(1))
    assert.deepEqual(q.take(), { id: 1, payload: "a", attempt: 1 })
    assert.equal(q.take(), undefined)
    q.ack(1)
    assert.throws(() => q.ack(1))
  },
  "2 and 3 priority and delay": async () => {
    const q = await make()
    q.add("a")
    q.add("late", { priority: 9, delayMs: 10 })
    q.add("b", { priority: 1 })
    q.add("c")
    clock.at = 9
    assert.equal(q.take().payload, "b")
    clock.at = 10
    assert.deepEqual(drain(q), ["late", "a", "c"])
  },
  "4 retries wait longer and keep their place": async () => {
    const { backoff } = await load("src/backoff.js")
    assert.deepEqual([1, 2, 3, 7, 20].map(backoff), [1000, 2000, 4000, 60000, 60000])
    const q = await make()
    q.add("a", { attempts: 9 })
    q.add("b")
    q.take()
    q.fail(1, "x")
    clock.at = 999
    assert.equal(q.take().payload, "b")
    clock.at = 1000
    assert.equal(q.take().attempt, 2)
    q.fail(1, "x")
    clock.at = 2999
    assert.equal(q.take(), undefined)
    q.add("c")
    clock.at = 3000
    assert.deepEqual(drain(q), ["a", "c"])
  },
  "5 the dead list": async () => {
    const q = await make()
    q.add("a", { attempts: 2 })
    q.take()
    q.fail(1, "first")
    clock.at = 1000
    q.take()
    q.fail(1, "last")
    assert.deepEqual(q.dead(), [{ id: 1, payload: "a", reason: "last" }])
    q.revive(1)
    assert.equal(q.take().attempt, 1)
    assert.deepEqual(q.dead(), [])
    assert.throws(() => q.revive(1))
  },
  "6 an expired lease": async () => {
    const q = await make(100)
    q.add("a", { attempts: 2 })
    q.take()
    clock.at = 100
    assert.throws(() => q.ack(1))
    assert.equal(q.take().attempt, 2)
    clock.at = 200
    assert.deepEqual(q.dead(), [{ id: 1, payload: "a", reason: "lease expired" }])
    const usual = await make()
    usual.add("a")
    usual.take()
    clock.at = 29_999
    usual.ack(1)
  },
  "7 keys": async () => {
    const q = await make()
    assert.equal(q.add("a", { key: "k", attempts: 1 }), 1)
    assert.equal(q.add("b", { key: "k" }), 1)
    q.take()
    assert.equal(q.add("b", { key: "k" }), 1)
    q.fail(1, "x")
    assert.equal(q.add("c", { key: "k" }), 2)
    assert.throws(() => q.revive(1))
    q.take()
    q.ack(2)
    q.revive(1)
  },
  "8 groups": async () => {
    const q = await make()
    q.add("a", { group: "g" })
    q.add("b", { group: "g" })
    q.add("c")
    q.add("d")
    assert.deepEqual(drain(q), ["a", "c", "d"])
    q.ack(1)
    assert.deepEqual(drain(q), ["b"])
  },
  "9 counts": async () => {
    const q = await make(100)
    q.add("a", { attempts: 1 })
    q.add("b")
    q.add("c", { delayMs: 500 })
    q.take()
    assert.deepEqual(q.stats(), { waiting: 1, delayed: 1, taken: 1, dead: 0 })
    clock.at = 600
    assert.deepEqual(q.stats(), { waiting: 2, delayed: 0, taken: 0, dead: 1 })
  },
  "10 save and restore": async () => {
    const { save, restore } = await load("src/snapshot.js")
    const q = await make(100)
    q.add("x", { attempts: 1 })
    q.take()
    q.fail(1, "gone")
    q.add("a", { key: "k", group: "g" })
    q.add("b", { group: "g" })
    q.add("c", { delayMs: 50, priority: 5 })
    q.take()
    const copy = restore(save(q), { now, leaseMs: 100 })
    assert.deepEqual(copy.stats(), q.stats())
    assert.equal(copy.add("z", { key: "k" }), 2)
    assert.equal(copy.take(), undefined)
    clock.at = 50
    assert.equal(copy.take().payload, "c")
    clock.at = 100
    assert.deepEqual(copy.take(), { id: 2, payload: "a", attempt: 2 })
    assert.equal(copy.add("new"), 5)
    assert.deepEqual(copy.dead(), [{ id: 1, payload: "x", reason: "gone" }])
  },
})
