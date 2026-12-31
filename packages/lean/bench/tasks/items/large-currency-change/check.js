import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const currencies = ["USD", "EUR", "JPY"]
const price = { USD: ["$12.05", "-$0.05"], EUR: ["12.05 EUR", "-0.05 EUR"], JPY: ["¥1205", "-¥5"] }
const total = { USD: "$12.00", EUR: "12.00 EUR", JPY: "¥1200" }
const items = [{ name: "a", cents: 1205 }, { name: "b", cents: -5 }]

await check({
  "the formatter": async () => {
    const { formatPrice } = await load("src/core/money.js")
    for (const currency of currencies)
      assert.deepEqual([formatPrice(1205, currency), formatPrice(-5, currency)], price[currency])
    assert.throws(() => formatPrice(1), TypeError)
    assert.throws(() => formatPrice(1, "GBP"), TypeError)
  },
  "every screen": async () => {
    for (let n = 1; n <= 40; n++) {
      const currency = currencies[n % 3]
      const [first, second] = price[currency]
      const { render } = await load(`src/features/f${String(n).padStart(2, "0")}/view.js`)
      const expected = [
        `a: ${first}\nb: ${second}`,
        `a: ${first}\nb: ${second}\nTotal: ${total[currency]}`,
        `${first} | ${second}`,
        `From ${second} to ${first}`,
      ][n % 4]
      assert.equal(render(items), expected, `screen ${n}`)
    }
  },
})
