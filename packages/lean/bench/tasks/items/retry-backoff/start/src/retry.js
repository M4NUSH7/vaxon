export async function retry(work, { attempts, baseMs, sleep }) {
  let last
  for (let attempt = 0; attempt <= attempts; attempt++) {
    try {
      return await work(attempt)
    } catch (error) {
      last = error
      await sleep(baseMs * attempt)
    }
  }
  return last
}
