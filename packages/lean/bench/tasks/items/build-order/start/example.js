import assert from "node:assert/strict"
import { buildOrder } from "./src/order.js"

const order = buildOrder(["site"], { site: ["js", "css"], js: [], css: [] })
assert.deepEqual(order, ["css", "js", "site"], "among ready names the alphabetically first comes first")
