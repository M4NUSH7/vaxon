import assert from "node:assert/strict"
import { invoice } from "./src/invoice.js"

const { shipping } = invoice("r005", [{ cents: 5050, quantity: 1 }])
assert.equal(shipping, 0, "shipping is free when the goods reach the threshold of the region")
