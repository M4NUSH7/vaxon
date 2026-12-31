import assert from "node:assert/strict"
import { freeSlots } from "./src/slots.js"

const free = freeSlots({ start: 100, end: 200 }, [{ start: 130, end: 170 }], 30)
assert.deepEqual(free, [
  { start: 100, end: 130 },
  { start: 170, end: 200 },
])
