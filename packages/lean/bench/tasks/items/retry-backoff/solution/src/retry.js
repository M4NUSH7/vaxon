export async function retry(work, { attempts, baseMs, maxMs, sleep, shouldRetry = () => true, signal }) {
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted()
    try {
      return await work(attempt)
    } catch (error) {
      if (attempt >= attempts || !shouldRetry(error)) throw error
    }
    await abortable(sleep, Math.min(maxMs, baseMs * 2 ** (attempt - 1)), signal)
  }
}

async function abortable(sleep, ms, signal) {
  if (!signal) return sleep(ms)
  signal.throwIfAborted()
  let stop
  const aborted = new Promise((_, reject) => {
    stop = () => reject(signal.reason)
    signal.addEventListener("abort", stop, { once: true })
  })
  try {
    await Promise.race([sleep(ms), aborted])
  } finally {
    signal.removeEventListener("abort", stop)
  }
}
