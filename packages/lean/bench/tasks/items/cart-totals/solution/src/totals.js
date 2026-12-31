import { discount, spread } from "./discount.js"

export function totals(lines, coupons = []) {
  const amounts = lines.map((line) => line.unitCents * line.quantity)
  const subtotal = amounts.reduce((a, b) => a + b, 0)
  const off = discount(subtotal, coupons)
  const shares = spread(amounts, off)
  const bases = new Map()
  lines.forEach((line, i) => bases.set(line.taxRate, (bases.get(line.taxRate) ?? 0) + amounts[i] - shares[i]))
  const taxes = [...bases]
    .sort((a, b) => a[0] - b[0])
    .map(([rate, base]) => ({ rate, cents: Math.round(Number((base * rate).toFixed(6))) }))
  const tax = taxes.reduce((sum, entry) => sum + entry.cents, 0)
  return { subtotal, discount: off, tax, total: subtotal - off + tax, taxes }
}
