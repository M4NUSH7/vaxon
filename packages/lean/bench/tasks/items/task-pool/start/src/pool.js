export async function mapLimit(items, limit, work) {
  const results = []
  for (let start = 0; start < items.length; start += limit) {
    const group = items.slice(start, start + limit)
    await Promise.all(group.map(async (item, index) => results.push(await work(item, start + index))))
  }
  return results
}
