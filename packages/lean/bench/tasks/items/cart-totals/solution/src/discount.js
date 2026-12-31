export function discount(subtotal, coupons) {
  const percent = coupons.find((coupon) => coupon.percent)?.percent ?? 0
  const fixed = coupons.find((coupon) => coupon.cents)?.cents ?? 0
  return Math.min(subtotal, Math.round((subtotal * percent) / 100) + fixed)
}

export function spread(amounts, off) {
  const subtotal = amounts.reduce((a, b) => a + b, 0)
  const exact = amounts.map((amount) => (subtotal ? (off * amount) / subtotal : 0))
  const shares = exact.map(Math.floor)
  exact
    .map((value, index) => ({ index, rest: value - shares[index] }))
    .sort((a, b) => b.rest - a.rest || a.index - b.index)
    .slice(0, off - shares.reduce((a, b) => a + b, 0))
    .forEach(({ index }) => shares[index]++)
  return shares
}
