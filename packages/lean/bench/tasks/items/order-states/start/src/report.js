export function refunded(orders) {
  return orders.filter((order) => order.status === "cancelled").reduce((sum, order) => sum + order.amount, 0)
}

export function describe(order) {
  return order.status
}
