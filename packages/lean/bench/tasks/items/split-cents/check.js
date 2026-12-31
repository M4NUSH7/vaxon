import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const split = async (...args) => (await load("src/split.js")).split(...args)

await check({
  "the shares add up": async () => assert.deepEqual(await split(100, [1, 1, 1]), [34, 33, 33]),
  "the largest fraction gets the cent": async () => assert.deepEqual(await split(100, [1, 2]), [33, 67]),
  "a tie goes to the earlier entry": async () => assert.deepEqual(await split(1, [1, 1]), [1, 0]),
  "a refund mirrors the charge": async () => assert.deepEqual(await split(-100, [1, 1, 1]), [-34, -33, -33]),
  "a zero weight gets nothing": async () => assert.deepEqual(await split(5, [0, 1, 1]), [0, 3, 2]),
  "bad input is refused": async () => {
    for (const [total, weights] of [[1.5, [1]], [10, []], [10, [0, 0]], [10, [-1, 2]], [10, [Infinity]]])
      await assert.rejects(split(total, weights), RangeError)
  },
})
