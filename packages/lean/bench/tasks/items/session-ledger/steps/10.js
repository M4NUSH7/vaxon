import assert from "node:assert/strict"
import { formatAmount, parseAmount } from "./src/money.js"
import { createLedger } from "./src/ledger.js"
import { incomeStatement, trialBalance } from "./src/report.js"
import { exportCsv } from "./src/csv.js"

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

ledger.post({
  date: "2024-03-15",
  text: "rent",
  lines: [
    { account: "rent", amount: "3.00" },
    { account: "bank", amount: "-3.00" },
  ],
})

assert.deepEqual(["bank", "rent", "sales"].map((account) => ledger.balance(account)), [950, 300, 1250])
assert.equal(ledger.balance("bank", { at: "2024-03-10" }), 1250)

assert.equal(ledger.reverse(1, "2024-03-20"), 3)
assert.equal(ledger.balance("sales"), 0)

ledger.close("2024-03-31")
assert.throws(() =>
  ledger.post({
    date: "2024-03-20",
    text: "late",
    lines: [
      { account: "bank", amount: "1.00" },
      { account: "sales", amount: "-1.00" },
    ],
  }),
)
assert.equal(
  ledger.post({
    date: "2024-04-05",
    text: "second sale",
    lines: [
      { account: "bank", amount: "5.00" },
      { account: "sales", amount: "-5.00" },
    ],
  }),
  4,
)

const list = ledger.entries()
assert.deepEqual(list.map((entry) => entry.number), [1, 2, 3, 4])
assert.deepEqual(list[2], {
  number: 3,
  date: "2024-03-20",
  text: "Reversal of #1",
  lines: [
    { account: "bank", amount: "-12.50" },
    { account: "sales", amount: "12.50" },
  ],
})

assert.deepEqual(trialBalance(ledger), {
  rows: [
    { account: "bank", debit: "2.00", credit: "" },
    { account: "rent", debit: "3.00", credit: "" },
    { account: "sales", debit: "", credit: "5.00" },
  ],
  debit: "5.00",
  credit: "5.00",
})
assert.deepEqual(trialBalance(ledger, { at: "2024-03-25" }).rows, [
  { account: "bank", debit: "", credit: "3.00" },
  { account: "rent", debit: "3.00", credit: "" },
])

assert.deepEqual(incomeStatement(ledger, { from: "2024-03-01", to: "2024-03-31" }), {
  income: "0.00",
  expense: "3.00",
  profit: "-3.00",
})
assert.deepEqual(incomeStatement(ledger, { from: "2024-04-01", to: "2024-04-30" }), {
  income: "5.00",
  expense: "0.00",
  profit: "5.00",
})

assert.equal(
  exportCsv(ledger),
  "number,date,account,amount,text\n" +
    '1,2024-03-10,bank,12.50,"sale, paid in ""cash"""\n' +
    '1,2024-03-10,sales,-12.50,"sale, paid in ""cash"""\n' +
    "2,2024-03-15,rent,3.00,rent\n" +
    "2,2024-03-15,bank,-3.00,rent\n" +
    "3,2024-03-20,bank,-12.50,Reversal of #1\n" +
    "3,2024-03-20,sales,12.50,Reversal of #1\n" +
    "4,2024-04-05,bank,5.00,second sale\n" +
    "4,2024-04-05,sales,-5.00,second sale\n",
)
