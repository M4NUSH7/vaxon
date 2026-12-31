export class OutOfStock extends Error {}

export function createStock() {
  const items = new Map()
  const onHand = (item) => items.get(item) ?? 0
  return {
    add(item, n) {
      items.set(item, onHand(item) + n)
    },
    onHand,
    available: onHand,
    hold(item, n) {
      if (onHand(item) < n) throw new OutOfStock(item)
      items.set(item, onHand(item) - n)
    },
    release(item, n) {
      items.set(item, onHand(item) + n)
    },
  }
}
