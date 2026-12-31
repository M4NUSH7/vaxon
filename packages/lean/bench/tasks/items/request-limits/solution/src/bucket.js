export function createBucket({ capacity, perSecond, now }) {
  let tokens = capacity
  let at = now()
  return {
    take(cost = 1) {
      const time = now()
      if (time > at) {
        tokens = Math.min(capacity, tokens + ((time - at) / 1000) * perSecond)
        at = time
      }
      if (cost > capacity) return { ok: false, retryMs: Infinity }
      if (tokens < cost) return { ok: false, retryMs: Math.ceil(((cost - tokens) / perSecond) * 1000) }
      tokens -= cost
      return { ok: true }
    },
  }
}
