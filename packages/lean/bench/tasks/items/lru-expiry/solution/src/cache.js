export function createCache({ limit, ttlMs, now }) {
  const entries = new Map()
  const live = (entry) => now() - entry.at < ttlMs
  const prune = () => {
    for (const [key, entry] of entries) if (!live(entry)) entries.delete(key)
  }
  const touch = (key, entry) => {
    entries.delete(key)
    entries.set(key, entry)
  }
  return {
    set(key, value) {
      entries.delete(key)
      prune()
      if (entries.size >= limit) entries.delete(entries.keys().next().value)
      entries.set(key, { value, at: now() })
    },
    get(key) {
      prune()
      const entry = entries.get(key)
      if (!entry) return undefined
      touch(key, entry)
      return entry.value
    },
    has(key) {
      prune()
      return entries.has(key)
    },
    size() {
      prune()
      return entries.size
    },
  }
}
