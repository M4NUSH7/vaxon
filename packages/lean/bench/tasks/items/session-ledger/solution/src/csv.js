const field = (value) => {
  const text = String(value)
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export function exportCsv(ledger) {
  const rows = ledger
    .entries()
    .flatMap((entry) => entry.lines.map((line) => [entry.number, entry.date, line.account, line.amount, entry.text]))
  return [["number", "date", "account", "amount", "text"], ...rows].map((row) => `${row.map(field).join(",")}\n`).join("")
}
