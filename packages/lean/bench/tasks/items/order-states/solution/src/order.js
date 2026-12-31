import { transitions } from "./machine.js"

export const create = (amount) => ({ status: "new", amount, refund: 0, history: [] })

export function apply(order, action, options) {
  const move = Object.hasOwn(transitions, action) ? transitions[action] : undefined
  if (!move?.from.includes(order.status) || move.allowed?.(order, options) === false)
    throw new Error(`cannot ${action}`)
  return {
    ...order,
    status: move.to,
    refund: order.refund + (move.refunds?.(order) ? order.amount : 0),
    history: [...order.history, { action, from: order.status, to: move.to, at: options.at }],
  }
}
