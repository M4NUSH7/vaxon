import { OutOfStock } from "./stock.js"

export function createOrders(stock) {
  const orders = new Map()
  const close = (id, status, apply) => {
    const order = orders.get(id)
    if (order?.status !== "held") throw new Error(`order ${id} is not held`)
    for (const [item, quantity] of order.wanted) apply(item, quantity)
    order.status = status
  }
  return {
    place(id, lines) {
      if (orders.has(id) && orders.get(id).status !== "cancelled") throw new Error(`order ${id} exists`)
      const wanted = new Map()
      for (const line of lines) {
        stock.check(line.quantity)
        wanted.set(line.item, (wanted.get(line.item) ?? 0) + line.quantity)
      }
      for (const [item, quantity] of wanted) if (stock.available(item) < quantity) throw new OutOfStock(item)
      for (const [item, quantity] of wanted) stock.hold(item, quantity)
      orders.set(id, { wanted, status: "held" })
    },
    cancel: (id) => close(id, "cancelled", stock.release),
    ship: (id) => close(id, "shipped", stock.remove),
    status: (id) => orders.get(id)?.status,
  }
}
