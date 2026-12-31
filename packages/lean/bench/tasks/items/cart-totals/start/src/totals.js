import { discount } from "./discount.js"

export function totals(lines, coupons = []) {
  const subtotal = lines.reduce((sum, line) => sum + line.unitCents * line.quantity, 0)
  const off = discount(subtotal, coupons)
  const tax = lines.reduce((sum, line) => sum + Math.round(line.unitCents * line.quantity * line.taxRate), 0)
  return { subtotal, discount: off, tax, total: subtotal - off + tax }
}
