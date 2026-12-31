import { formatAmount } from "./money.js"

export function trialBalance(ledger, { at } = {}) {
  let debit = 0
  let credit = 0
  const rows = []
  for (const { name, type } of ledger.accounts().sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const normal = ledger.balance(name, { at })
    const net = ["asset", "expense"].includes(type) ? normal : -normal
    if (!net) continue
    if (net > 0) debit += net
    else credit -= net
    rows.push({ account: name, debit: net > 0 ? formatAmount(net) : "", credit: net < 0 ? formatAmount(-net) : "" })
  }
  return { rows, debit: formatAmount(debit), credit: formatAmount(credit) }
}

export function incomeStatement(ledger, { from, to }) {
  const total = (wanted) =>
    ledger
      .accounts()
      .filter((account) => account.type === wanted)
      .reduce((sum, account) => sum + ledger.balance(account.name, { from, at: to }), 0)
  const income = total("income")
  const expense = total("expense")
  return { income: formatAmount(income), expense: formatAmount(expense), profit: formatAmount(income - expense) }
}
