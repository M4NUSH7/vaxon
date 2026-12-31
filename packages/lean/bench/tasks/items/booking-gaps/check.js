import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const run = async (bookings, minutes = 30) =>
  (await load("src/slots.js")).freeSlots({ start: 540, end: 1020 }, bookings, minutes).map((s) => [s.start, s.end])
const book = (start, end) => ({ start, end })

await check({
  "a gap of exactly the length counts": async () =>
    assert.deepEqual(await run([book(570, 990)]), [[540, 570], [990, 1020]]),
  "a booking inside another": async () => assert.deepEqual(await run([book(600, 900), book(660, 690)]), [[540, 600], [900, 1020]]),
  "bookings outside the opening hours": async () => {
    assert.deepEqual(await run([book(480, 600), book(1080, 1140)]), [[600, 1020]])
    assert.deepEqual(await run([book(1000, 1100)]), [[540, 1000]])
  },
  "no booking and a full day": async () => {
    assert.deepEqual(await run([]), [[540, 1020]])
    assert.deepEqual(await run([book(500, 1100)]), [])
  },
  "a length of zero gives no empty range": async () => assert.deepEqual(await run([book(540, 1020)], 0), []),
  "the input stays as it was": async () => {
    const input = [book(900, 960), book(600, 660)]
    await run(input)
    assert.equal(input[0].start, 900)
  },
})
