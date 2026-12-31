import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const day = 86_400_000
const lib = async () => ({ ...(await load("src/order.js")), ...(await load("src/report.js")) })
const walk = (apply, order, ...actions) => actions.reduce((o, action) => apply(o, action, { at: 0 }), order)

await check({
  "a return ends in a refund": async () => {
    const { create, apply, refunded, describe } = await lib()
    let order = walk(apply, create(500), "pay", "ship", "deliver")
    order = apply(order, "requestReturn", { at: 30 * day, reason: "broken" })
    assert.equal(describe(order), "Return requested")
    order = apply(order, "acceptReturn", { at: 31 * day })
    assert.deepEqual([order.status, describe(order), refunded([order])], ["refunded", "Refunded", 500])
    assert.deepEqual(order.history.at(-1), { action: "acceptReturn", from: "returning", to: "refunded", at: 31 * day })
  },
  "too late, without a reason, or twice": async () => {
    const { create, apply } = await lib()
    const delivered = walk(apply, create(5), "pay", "ship", "deliver")
    assert.throws(() => apply(delivered, "requestReturn", { at: 30 * day + 1, reason: "x" }))
    assert.throws(() => apply(delivered, "requestReturn", { at: 1, reason: "  " }))
    const asked = apply(delivered, "requestReturn", { at: 1, reason: "x" })
    const back = apply(asked, "rejectReturn", { at: 2 })
    assert.equal(back.status, "delivered")
    assert.throws(() => apply(back, "requestReturn", { at: 3, reason: "x" }))
  },
  "a refused move leaves no trace": async () => {
    const { create, apply } = await lib()
    const order = create(5)
    assert.throws(() => apply(order, "ship", { at: 0 }))
    const paid = apply(order, "pay", { at: 0 })
    assert.deepEqual([order.status, order.history.length, paid.history.length], ["new", 0, 1])
  },
  "only a paid cancel refunds": async () => {
    const { create, apply, refunded, describe } = await lib()
    const unpaid = walk(apply, create(100), "cancel")
    const paid = walk(apply, create(7), "pay", "cancel")
    assert.equal(refunded([unpaid, paid]), 7)
    assert.equal(describe(unpaid), "Cancelled")
  },
})
