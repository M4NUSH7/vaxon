import assert from "node:assert/strict"
import { formatPrice } from "./src/core/money.js"

assert.equal(formatPrice(250, "EUR"), "2.50 EUR")
