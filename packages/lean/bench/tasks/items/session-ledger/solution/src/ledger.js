import { formatAmount, parseAmount } from "./money.js"

const types = ["asset", "liability", "equity", "income", "expense"]

const valid = (date) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const time = new Date(`${date}T00:00:00Z`)
  return !Number.isNaN(time.getTime()) && time.toISOString().startsWith(date)
}

export function createLedger() {
  const accounts = new Map()
  const posted = []
  let closed = ""
  const add = (date, text, lines, reverses) => {
    if (!valid(date) || date <= closed) throw new Error(`bad date ${date}`)
    posted.push({ number: posted.length + 1, date, text, lines, reverses })
    return posted.length
  }
  const sorted = () => posted.toSorted((a, b) => a.date.localeCompare(b.date) || a.number - b.number)
  return {
    open(account, type) {
      if (accounts.has(account) || !types.includes(type)) throw new Error(`cannot open ${account}`)
      accounts.set(account, type)
    },
    post({ date, text, lines }) {
      const parsed = lines.map((line) => ({ account: line.account, cents: parseAmount(line.amount) }))
      if (parsed.length < 2 || parsed.some((line) => !accounts.has(line.account) || !line.cents))
        throw new Error("bad lines")
      if (parsed.reduce((sum, line) => sum + line.cents, 0)) throw new Error("not balanced")
      return add(date, text, parsed)
    },
    reverse(number, date) {
      const entry = posted[number - 1]
      if (!entry || entry.reverses || posted.some((other) => other.reverses === number) || date < entry.date)
        throw new Error(`cannot reverse ${number}`)
      const lines = entry.lines.map((line) => ({ account: line.account, cents: -line.cents }))
      return add(date, `Reversal of #${number}`, lines, number)
    },
    close(date) {
      if (!valid(date) || date <= closed) throw new Error("closing only moves forward")
      closed = date
    },
    balance(account, { at, from } = {}) {
      if (!accounts.has(account)) throw new Error(`no account ${account}`)
      let cents = 0
      for (const entry of posted) {
        if ((at && entry.date > at) || (from && entry.date < from)) continue
        for (const line of entry.lines) if (line.account === account) cents += line.cents
      }
      return ["asset", "expense"].includes(accounts.get(account)) ? cents : 0 - cents
    },
    accounts: () => [...accounts].map(([name, type]) => ({ name, type })),
    entries: () =>
      sorted().map(({ number, date, text, lines }) => ({
        number,
        date,
        text,
        lines: lines.map((line) => ({ account: line.account, amount: formatAmount(line.cents) })),
      })),
  }
}
