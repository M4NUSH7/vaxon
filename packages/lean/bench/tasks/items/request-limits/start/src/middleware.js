import { createBucket } from "./bucket.js"

export function limit(options) {
  const bucket = createBucket(options)
  return (request) => {
    const result = bucket.take()
    return result.ok ? { status: 200 } : { status: 429, retryAfter: result.retryMs / 1000 }
  }
}
