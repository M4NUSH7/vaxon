export const segments = (path) => path.replace(/^\//, "").replace(/\/$/, "").split("/")

const rank = (segment) => (segment.startsWith("*") ? 0 : segment.startsWith(":") ? 1 : 2)

export function match(wanted, got) {
  const rest = wanted.at(-1).startsWith("*")
  if (rest ? got.length < wanted.length : got.length !== wanted.length) return undefined
  const params = {}
  for (let i = 0; i < wanted.length; i++) {
    const name = wanted[i].slice(1)
    if (wanted[i].startsWith("*")) params[name] = got.slice(i).join("/")
    else if (wanted[i].startsWith(":")) {
      if (!got[i]) return undefined
      params[name] = got[i]
    } else if (wanted[i] !== got[i]) return undefined
  }
  return params
}

export function compare(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (rank(a[i]) !== rank(b[i])) return rank(b[i]) - rank(a[i])
  return b.length - a.length
}
