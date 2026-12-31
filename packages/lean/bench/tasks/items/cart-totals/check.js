import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const line = (name, unitCents, quantity = 1, taxRate = 0.1) => ({ name, unitCents, quantity, taxRate })
const totals = async (...args) => {
  const { subtotal, discount, tax, total } = (await load("src/totals.js")).totals(...args)
  return { subtotal, discount, tax, total }
}
const receipt = async (...args) => (await load("src/receipt.js")).receipt(...args)

await check({
  "percentage before the fixed amount, whatever the order": async () => {
    const got = await totals([line("a", 1000, 1, 0)], [{ cents: 100 }, { percent: 10 }])
    assert.equal(got.discount, 200)
  },
  "never below zero": async () => assert.equal((await totals([line("a", 100)], [{ cents: 500 }])).total, 0),
  "tax is on the discounted amount, rounded once per rate": async () => {
    assert.equal((await totals([line("a", 5), line("b", 5)])).tax, 1)
    assert.equal((await totals([line("a", 1000)], [{ percent: 50 }])).tax, 50)
  },
  "the discount is spread exactly over the rates": async () => {
    const lines = [line("a", 100, 1, 0), line("b", 100, 1, 0.5), line("c", 100, 1, 0.5)]
    assert.deepEqual(await totals(lines, [{ cents: 100 }]), { subtotal: 300, discount: 100, tax: 67, total: 267 })
  },
  "the receipt": async () => {
    assert.deepEqual(await receipt([line("Tea", 105, 2, 0.2), line("Bun", 1000, 1, 0.07)]), [
      "Tea x 2: 2.10", "Bun x 1: 10.00", "Tax 7%: 0.70", "Tax 20%: 0.42", "Total: 13.22",
    ])
    assert.ok((await receipt([line("Tea", 100, 1, 0)], [{ cents: 5 }])).includes("Discount: -0.05"))
  },
})
