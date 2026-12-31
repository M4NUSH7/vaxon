export function createBucket({ capacity, perSecond, now }) {
  let tokens = capacity
  let at = now()
  return {
    take(cost = 1) {
      const seconds = Math.floor((now() - at) / 1000)
      tokens += seconds * perSecond
      at = now()
      if (tokens <= 0) return { ok: false, retryMs: 1000 / perSecond }
      tokens -= cost
      return { ok: true }
    },
  }
}
