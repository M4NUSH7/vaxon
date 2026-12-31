export class OutOfStock extends Error {
  constructor(item) {
    super(`out of stock: ${item}`)
    this.item = item
  }
}

const positive = (n) => {
  if (!Number.isInteger(n) || n < 1) throw new RangeError("quantity must be a positive integer")
}

export function createStock() {
  const items = new Map()
  const held = new Map()
  const onHand = (item) => items.get(item) ?? 0
  const available = (item) => onHand(item) - (held.get(item) ?? 0)
  const change = (map, item, n) => map.set(item, (map.get(item) ?? 0) + n)
  return {
    add(item, n) {
      positive(n)
      change(items, item, n)
    },
    onHand,
    available,
    check: positive,
    hold(item, n) {
      positive(n)
      if (available(item) < n) throw new OutOfStock(item)
      change(held, item, n)
    },
    release(item, n) {
      change(held, item, -n)
    },
    remove(item, n) {
      change(held, item, -n)
      change(items, item, -n)
    },
  }
}
