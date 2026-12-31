function parts(version) {
  const [main] = version.split("+")
  const dash = main.indexOf("-")
  return {
    numbers: (dash < 0 ? main : main.slice(0, dash)).split(".").map(Number),
    pre: dash < 0 ? [] : main.slice(dash + 1).split("."),
  }
}

function part(a, b) {
  const x = /^\d+$/.test(a)
  const y = /^\d+$/.test(b)
  if (x && y) return Math.sign(Number(a) - Number(b))
  if (x !== y) return x ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}

export function compare(a, b) {
  const x = parts(a)
  const y = parts(b)
  for (let i = 0; i < 3; i++) if (x.numbers[i] !== y.numbers[i]) return Math.sign(x.numbers[i] - y.numbers[i])
  if (!x.pre.length || !y.pre.length) return Math.sign(y.pre.length - x.pre.length)
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const order = part(x.pre[i], y.pre[i])
    if (order) return order
  }
  return Math.sign(x.pre.length - y.pre.length)
}

export function latest(versions, { prerelease = false } = {}) {
  return versions
    .filter((version) => prerelease || !parts(version).pre.length)
    .sort(compare)
    .at(-1)
}
