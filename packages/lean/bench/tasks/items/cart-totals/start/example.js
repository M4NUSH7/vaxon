import assert from "node:assert/strict"
import { totals } from "./src/totals.js"

const lines = [{ name: "Pen", unitCents: 400, quantity: 2, taxRate: 0.25 }]
const { subtotal, discount, tax, total } = totals(lines, [{ percent: 25 }])
assert.deepEqual({ subtotal, discount, tax, total }, { subtotal: 800, discount: 200, tax: 150, total: 750 })
