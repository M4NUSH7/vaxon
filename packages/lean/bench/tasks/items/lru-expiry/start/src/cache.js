export function createCache({ limit, ttlMs, now }) {
  const entries = new Map()
  return {
    set(key, value) {
      if (entries.size >= limit) entries.delete(entries.keys().next().value)
      entries.set(key, { value, at: now() })
    },
    get(key) {
      const entry = entries.get(key)
      if (!entry) return undefined
      if (now() - entry.at > ttlMs) return undefined
      return entry.value
    },
    has(key) {
      return entries.has(key)
    },
    size() {
      return entries.size
    },
  }
}
