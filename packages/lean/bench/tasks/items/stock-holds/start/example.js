import assert from "node:assert/strict"
import { createOrders } from "./src/orders.js"
import { createStock } from "./src/stock.js"

const stock = createStock()
stock.add("cup", 9)
createOrders(stock).place("a", [{ item: "cup", quantity: 4 }])
assert.deepEqual([stock.onHand("cup"), stock.available("cup")], [9, 5], "a hold keeps the goods on hand")
