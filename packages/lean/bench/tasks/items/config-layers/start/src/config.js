import { merge } from "./merge.js"

const names = ["defaults", "user", "project"]

export function resolve(layers) {
  return names.reduce((result, name) => merge(result, layers[name]), {})
}

export function explain(layers, path) {
  for (const layer of names) {
    const value = path.split(".").reduce((node, key) => node?.[key], layers[layer])
    if (value !== undefined) return { value, layer }
  }
}
