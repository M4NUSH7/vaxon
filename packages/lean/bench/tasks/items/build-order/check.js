import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const order = async (...args) => (await load("src/order.js")).buildOrder(...args)

await check({
  "dependencies first, ties by name": async () =>
    assert.deepEqual(await order(["app"], { app: ["ui", "db"], ui: ["log"], db: ["log"], log: [], spare: [] }), [
      "log", "db", "ui", "app",
    ]),
  "the first ready name, not the first found": async () =>
    assert.deepEqual(await order(["z", "b"], { z: [], b: ["c"], c: [] }), ["c", "b", "z"]),
  "a missing name says who needs it": async () =>
    assert.rejects(order(["app"], { app: ["gone"] }), (e) => e.message.includes("gone") && e.message.includes("app")),
  "a cycle is reported as a loop": async () =>
    assert.rejects(order(["start"], { start: ["m"], m: ["z"], z: ["b"], b: ["m"] }), (e) => {
      assert.deepEqual(e.cycle, ["b", "m", "z"])
      return true
    }),
  "what no target needs is ignored": async () =>
    assert.deepEqual(await order(["a"], { a: [], x: ["y"], y: ["x", "nowhere"] }), ["a"]),
  "a very long chain": async () => {
    const graph = Object.fromEntries(Array.from({ length: 50000 }, (_, i) => [`n${i}`, i ? [`n${i - 1}`] : []]))
    assert.equal((await order(["n49999"], graph)).length, 50000)
  },
})
