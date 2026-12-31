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

assert.equal(
  ledger.post({
    date: "2024-03-10",
    text: 'sale, paid in "cash"',
    lines: [
      { account: "bank", amount: "12.50" },
      { account: "sales", amount: "-12.50" },
    ],
  }),
  1,
)
