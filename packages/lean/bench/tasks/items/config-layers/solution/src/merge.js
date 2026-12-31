export const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)

export function merge(base, over) {
  const result = structuredClone(base)
  for (const [key, value] of Object.entries(over ?? {})) {
    if (value === null) delete result[key]
    else if (isObject(value)) result[key] = merge(isObject(result[key]) ? result[key] : {}, value)
    else result[key] = structuredClone(value)
  }
  return result
}
