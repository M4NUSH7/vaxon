import assert from "node:assert/strict"
import { split } from "./src/split.js"

const shares = split(200, [1, 1, 1])
assert.equal(
  shares.reduce((sum, share) => sum + share, 0),
  200,
  "the shares add up to the total",
)
