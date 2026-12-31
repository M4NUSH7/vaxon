export function parseEnv(env) {
  const out = {}
  for (const [name, text] of Object.entries(env)) {
    if (!name.startsWith("APP_")) continue
    const path = name.slice(4).toLowerCase().split("__")
    const last = path.pop()
    const node = path.reduce((node, key) => (node[key] ??= {}), out)
    node[last] = read(text)
  }
  return out
}

function read(text) {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}
