import { createBucket } from "./bucket.js"

export function limit(options) {
  const buckets = new Map()
  return ({ ip, apiKey, path }) => {
    if (path === "/health") return { status: 200 }
    const client = apiKey ? `key ${apiKey}` : `ip ${ip}`
    if (!buckets.has(client)) buckets.set(client, createBucket(options))
    const result = buckets.get(client).take(path === "/export" ? 5 : 1)
    return result.ok ? { status: 200 } : { status: 429, retryAfter: Math.ceil(result.retryMs / 1000) }
  }
}
