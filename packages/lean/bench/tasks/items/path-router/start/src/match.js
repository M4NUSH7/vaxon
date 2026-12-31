export function match(pattern, path) {
  const wanted = pattern.split("/")
  const got = path.split("/")
  const params = {}
  for (let i = 0; i < wanted.length; i++) {
    if (wanted[i].startsWith(":")) params[wanted[i].slice(1)] = got[i]
    else if (wanted[i] !== got[i]) return undefined
  }
  return params
}
