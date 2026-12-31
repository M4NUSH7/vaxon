export function createOrders(stock) {
  const orders = new Map()
  return {
    place(id, lines) {
      for (const line of lines) stock.hold(line.item, line.quantity)
      orders.set(id, { lines, status: "held" })
    },
    cancel(id) {
      const order = orders.get(id)
      for (const line of order.lines) stock.release(line.item, line.quantity)
      order.status = "cancelled"
    },
    ship(id) {
      orders.get(id).status = "shipped"
    },
    status: (id) => orders.get(id)?.status,
  }
}
