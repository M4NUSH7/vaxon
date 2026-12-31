import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const regions = Array.from({ length: 90 }, (_, i) => ({
  code: `r${String(i + 1).padStart(3, "0")}`,
  percent: 5 + ((i + 1) % 17),
  fee: 400 + (i + 1),
  freeFrom: 5000 + (i + 1) * 10,
}))
const invoice = async (code, ...amounts) =>
  (await load("src/invoice.js")).invoice(code, amounts.map((cents) => ({ cents, quantity: 1 })))

await check({
  "tax in every region": async () => {
    const wrong = []
    for (const { code, percent } of regions)
      for (let goods = 1; goods <= 400; goods++)
        if ((await invoice(code, goods)).tax !== Math.floor((goods * percent + 50) / 100)) {
          wrong.push(code)
          break
        }
    assert.deepEqual(wrong, [])
  },
  "shipping at the threshold": async () => {
    for (const { code, fee, freeFrom } of regions) {
      assert.equal((await invoice(code, freeFrom)).shipping, 0, `${code} at the threshold`)
      assert.equal((await invoice(code, freeFrom - 1)).shipping, fee, `${code} below it`)
    }
  },
  "the total adds up": async () => {
    const got = await invoice("r002", 1000, 2000)
    assert.equal(got.total, 3000 + got.tax + got.shipping)
  },
})
