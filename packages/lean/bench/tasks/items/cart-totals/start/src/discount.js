export function discount(subtotal, coupons) {
  let left = subtotal
  for (const coupon of coupons) {
    if (coupon.percent) left -= Math.round((left * coupon.percent) / 100)
    if (coupon.cents) left -= coupon.cents
  }
  return subtotal - left
}
