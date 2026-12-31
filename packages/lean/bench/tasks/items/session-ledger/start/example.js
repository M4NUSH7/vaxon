import assert from "node:assert/strict"
import { formatAmount, parseAmount } from "./src/money.js"

assert.equal(parseAmount("7.5"), 750)
assert.equal(formatAmount(750), "7.50")
