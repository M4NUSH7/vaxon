import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const make = async () => (await load("src/emitter.js")).createEmitter()

await check({
  "removing during an emit skips nobody": async () => {
    const e = await make()
    const seen = []
    const stop = e.on("x", () => {
      seen.push(1)
      stop()
    })
    e.on("x", () => seen.push(2))
    e.emit("x")
    e.emit("x")
    assert.deepEqual(seen, [1, 2, 2])
  },
  "adding during an emit waits for the next one": async () => {
    const e = await make()
    let late = 0
    e.once("x", () => e.on("x", () => late++))
    e.emit("x")
    assert.equal(late, 0)
    e.emit("x")
    assert.equal(late, 1)
  },
  "once runs once even when it emits again": async () => {
    const e = await make()
    let runs = 0
    e.once("x", () => {
      if (++runs < 3) e.emit("x")
    })
    e.emit("x")
    assert.equal(runs, 1)
  },
  "off removes a once registration and ignores strangers": async () => {
    const e = await make()
    const fn = () => assert.fail("ran")
    const other = () => {}
    e.on("x", other)
    e.once("x", fn)
    e.off("x", fn)
    e.off("x", () => {})
    assert.equal(e.count("x"), 1)
    e.emit("x")
  },
  "a returned function removes its own registration": async () => {
    const e = await make()
    const seen = []
    const a = () => seen.push("a")
    const first = e.on("x", a)
    e.on("x", () => seen.push("b"))
    e.on("x", a)
    first()
    first()
    e.emit("x")
    assert.deepEqual(seen, ["b", "a"])
  },
  "errors do not stop the others": async () => {
    const e = await make()
    let after = 0
    e.on("x", () => {
      throw new Error("one")
    })
    e.on("x", () => after++)
    assert.throws(() => e.emit("x"), /one/)
    e.on("x", () => {
      throw new Error("two")
    })
    assert.throws(() => e.emit("x"), AggregateError)
    assert.equal(after, 2)
    e.emit("constructor")
    assert.equal(e.count("toString"), 0)
  },
})
