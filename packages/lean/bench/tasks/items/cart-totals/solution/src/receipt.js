import { totals } from "./totals.js"

const money = (cents) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`

export function receipt(lines, coupons = []) {
  const sum = totals(lines, coupons)
  return [
    ...lines.map((line) => `${line.name} x ${line.quantity}: ${money(line.unitCents * line.quantity)}`),
    ...(sum.discount ? [`Discount: -${money(sum.discount)}`] : []),
    ...sum.taxes.map((tax) => `Tax ${Number((tax.rate * 100).toFixed(4))}%: ${money(tax.cents)}`),
    `Total: ${money(sum.total)}`,
  ]
}
