import assert from "node:assert/strict"
import { apply, create } from "./src/order.js"

const order = ["pay", "ship", "deliver"].reduce((done, action) => apply(done, action, { at: 5 }), create(30))
assert.equal(order.status, "delivered")
