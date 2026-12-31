export function merge(base, over) {
  for (const [key, value] of Object.entries(over ?? {})) {
    if (value === null) continue
    if (typeof value === "object" && typeof base[key] === "object") merge(base[key], value)
    else base[key] = value
  }
  return base
}
