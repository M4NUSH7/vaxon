import { transitions } from "./machine.js"

export const create = (amount) => ({ status: "new", amount, history: [] })

export function apply(order, action, { at }) {
  const move = transitions[action]
  order.history.push({ action, from: order.status, to: move.to, at })
  if (!move.from.includes(order.status)) throw new Error(`cannot ${action}`)
  return { ...order, status: move.to }
}
