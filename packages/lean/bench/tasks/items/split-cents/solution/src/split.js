export function split(totalCents, weights) {
  const sum = weights.reduce((a, b) => a + b, 0)
  if (!Number.isSafeInteger(totalCents) || weights.some((w) => !Number.isFinite(w) || w < 0) || !(sum > 0))
    throw new RangeError("cannot split")
  const total = Math.abs(totalCents)
  const exact = weights.map((weight) => (total * weight) / sum)
  const shares = exact.map(Math.floor)
  const left = total - shares.reduce((a, b) => a + b, 0)
  exact
    .map((value, index) => ({ index, rest: value - shares[index] }))
    .sort((a, b) => b.rest - a.rest || a.index - b.index)
    .slice(0, left)
    .forEach(({ index }) => shares[index]++)
  return totalCents < 0 ? shares.map((share) => 0 - share) : shares
}
