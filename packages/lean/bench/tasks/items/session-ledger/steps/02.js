import assert from "node:assert/strict"
import { formatAmount, parseAmount } from "./src/money.js"
import { createLedger } from "./src/ledger.js"

assert.equal(parseAmount("7.5"), 750)
assert.equal(formatAmount(750), "7.50")

const ledger = createLedger()
ledger.open("bank", "asset")
ledger.open("sales", "income")
ledger.open("rent", "expense")
assert.throws(() => ledger.open("bank", "income"))
