import { totals } from "./totals.js"

const money = (cents) => `${Math.floor(cents / 100)}.${cents % 100}`

export function receipt(lines, coupons = []) {
  const sum = totals(lines, coupons)
  return [
    ...lines.map((line) => `${line.name} x ${line.quantity}: ${money(line.unitCents)}`),
    `Discount: -${money(sum.discount)}`,
    `Tax: ${money(sum.tax)}`,
    `Total: ${money(sum.total)}`,
  ]
}
