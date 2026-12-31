import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const make = async () => {
  const ledger = (await load("src/ledger.js")).createLedger()
  for (const [name, type] of [["cash", "asset"], ["loan", "liability"], ["capital", "equity"], ["sales", "income"], ["rent", "expense"]])
    ledger.open(name, type)
  const post = (date, debit, credit, amount, text = "t") =>
    ledger.post({ date, text, lines: [{ account: debit, amount }, { account: credit, amount: `-${amount}` }] })
  return { ledger, post }
}

await check({
  "1 amounts": async () => {
    const { parseAmount, formatAmount } = await load("src/money.js")
    assert.deepEqual(["12", "12.3", "-0.05"].map(parseAmount), [1200, 1230, -5])
    assert.deepEqual([-5, 0, 1230].map(formatAmount), ["-0.05", "0.00", "12.30"])
    for (const bad of ["", "1.234", " 1", "+1", "1.", ".5", "1e3"]) assert.throws(() => parseAmount(bad), SyntaxError, bad)
  },
  "2 accounts": async () => {
    const { ledger } = await make()
    assert.throws(() => ledger.open("cash", "asset"))
    assert.throws(() => ledger.open("x", "money"))
  },
  "3 a refused entry changes nothing": async () => {
    const { ledger, post } = await make()
    const line = (account, amount) => ({ account, amount })
    for (const [date, lines] of [
      ["2025-02-29", [line("cash", "1"), line("sales", "-1")]],
      ["2025-1-01", [line("cash", "1"), line("sales", "-1")]],
      ["2025-01-01", [line("cash", "0")]],
      ["2025-01-01", [line("cash", "1"), line("sales", "-2")]],
      ["2025-01-01", [line("cash", "1"), line("none", "-1")]],
      ["2025-01-01", [line("cash", "0"), line("sales", "0")]],
    ])
      assert.throws(() => ledger.post({ date, text: "", lines }))
    assert.equal(post("2024-02-29", "cash", "sales", "0.10"), 1)
  },
  "4 balances": async () => {
    const { ledger, post } = await make()
    post("2025-01-05", "cash", "capital", "100")
    post("2025-02-01", "rent", "cash", "30")
    assert.deepEqual(["cash", "capital", "rent"].map((a) => ledger.balance(a)), [7000, 10000, 3000])
    assert.equal(ledger.balance("cash", { at: "2025-01-05" }), 10000)
  },
  "5 reversal": async () => {
    const { ledger, post } = await make()
    post("2025-01-05", "cash", "sales", "8")
    assert.throws(() => ledger.reverse(1, "2025-01-04"))
    assert.equal(ledger.reverse(1, "2025-01-05"), 2)
    assert.equal(ledger.balance("sales"), 0)
    assert.equal(ledger.entries()[1].text, "Reversal of #1")
    assert.throws(() => ledger.reverse(1, "2025-02-01"))
    assert.throws(() => ledger.reverse(2, "2025-02-01"))
    assert.throws(() => ledger.reverse(9, "2025-02-01"))
  },
  "6 closed books": async () => {
    const { ledger, post } = await make()
    post("2025-01-05", "cash", "sales", "8")
    ledger.close("2025-01-31")
    assert.throws(() => post("2025-01-31", "cash", "sales", "1"))
    assert.throws(() => ledger.reverse(1, "2025-01-31"))
    assert.throws(() => ledger.close("2025-01-30"))
    assert.equal(ledger.reverse(1, "2025-02-01"), 2)
  },
  "7 entries are ordered copies": async () => {
    const { ledger, post } = await make()
    post("2025-03-01", "cash", "sales", "2")
    post("2025-01-01", "cash", "loan", "5.5")
    const got = ledger.entries()
    assert.deepEqual(got.map((e) => e.number), [2, 1])
    assert.deepEqual(got[0].lines, [{ account: "cash", amount: "5.50" }, { account: "loan", amount: "-5.50" }])
    got[0].lines[0].amount = "999"
    got[0].lines.push({})
    assert.equal(ledger.entries()[0].lines.length, 2)
    assert.equal(ledger.balance("cash"), 750)
  },
  "8 trial balance": async () => {
    const { ledger, post } = await make()
    post("2025-01-01", "cash", "capital", "100")
    post("2025-01-02", "rent", "cash", "100")
    post("2025-02-01", "cash", "sales", "7")
    const { trialBalance } = await load("src/report.js")
    assert.deepEqual(trialBalance(ledger, { at: "2025-01-31" }), {
      rows: [{ account: "capital", debit: "", credit: "100.00" }, { account: "rent", debit: "100.00", credit: "" }],
      debit: "100.00",
      credit: "100.00",
    })
    assert.equal(trialBalance(ledger).rows.length, 4)
  },
  "9 income statement": async () => {
    const { ledger, post } = await make()
    post("2025-01-31", "cash", "sales", "50")
    post("2025-02-01", "cash", "sales", "7")
    post("2025-02-28", "rent", "cash", "10")
    post("2025-03-01", "rent", "cash", "1")
    const { incomeStatement } = await load("src/report.js")
    assert.deepEqual(incomeStatement(ledger, { from: "2025-02-01", to: "2025-02-28" }), {
      income: "7.00",
      expense: "10.00",
      profit: "-3.00",
    })
  },
  "10 export": async () => {
    const { ledger, post } = await make()
    post("2025-01-01", "cash", "sales", "1", 'say "a, b"\nthen')
    const { exportCsv } = await load("src/csv.js")
    assert.equal(
      exportCsv(ledger),
      'number,date,account,amount,text\n1,2025-01-01,cash,1.00,"say ""a, b""\nthen"\n1,2025-01-01,sales,-1.00,"say ""a, b""\nthen"\n',
    )
  },
})
