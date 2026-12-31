export function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

export function latest(versions) {
  return versions.sort(compare).at(-1)
}
