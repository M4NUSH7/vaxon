export function refunded(orders) {
  return orders.reduce((sum, order) => sum + order.refund, 0)
}

export function describe(order) {
  if (order.status === "returning") return "Return requested"
  return order.status[0].toUpperCase() + order.status.slice(1)
}
