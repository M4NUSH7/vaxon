import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const make = async () => {
  const { createStock, OutOfStock } = await load("src/stock.js")
  const { createOrders } = await load("src/orders.js")
  const stock = createStock()
  stock.add("nut", 5)
  stock.add("bolt", 2)
  return { stock, orders: createOrders(stock), OutOfStock }
}
const line = (item, quantity) => ({ item, quantity })
const counts = (stock, item) => [stock.onHand(item), stock.available(item)]

await check({
  "a hold keeps the goods on hand": async () => {
    const { stock, orders } = await make()
    orders.place("1", [line("nut", 3)])
    assert.deepEqual(counts(stock, "nut"), [5, 2])
    orders.ship("1")
    assert.deepEqual(counts(stock, "nut"), [2, 2])
  },
  "all or nothing, repeated items counted together": async () => {
    const { stock, orders, OutOfStock } = await make()
    assert.throws(
      () => orders.place("1", [line("nut", 3), line("bolt", 1), line("nut", 3)]),
      (e) => e instanceof OutOfStock && e.item === "nut",
    )
    assert.deepEqual([counts(stock, "nut"), counts(stock, "bolt"), orders.status("1")], [[5, 5], [2, 2], undefined])
  },
  "only a held order closes": async () => {
    const { stock, orders } = await make()
    const lines = [line("nut", 2)]
    orders.place("1", lines)
    lines[0].quantity = 50
    lines.push(line("bolt", 1))
    orders.cancel("1")
    assert.throws(() => orders.cancel("1"))
    assert.throws(() => orders.ship("1"))
    assert.throws(() => orders.ship("none"))
    assert.deepEqual([counts(stock, "nut"), counts(stock, "bolt")], [[5, 5], [2, 2]])
  },
  "an id is free again only after a cancel": async () => {
    const { orders } = await make()
    orders.place("1", [line("nut", 1)])
    assert.throws(() => orders.place("1", [line("nut", 1)]))
    orders.cancel("1")
    orders.place("1", [line("nut", 1)])
    orders.ship("1")
    assert.throws(() => orders.place("1", [line("nut", 1)]))
  },
  "quantities are positive integers": async () => {
    const { stock, orders } = await make()
    for (const n of [0, -1, 1.5]) {
      assert.throws(() => stock.add("nut", n), RangeError)
      assert.throws(() => orders.place("x", [line("nut", 2), line("nut", n)]), RangeError)
    }
    assert.deepEqual(counts(stock, "nut"), [5, 5])
  },
})
