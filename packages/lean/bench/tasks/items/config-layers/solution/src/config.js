import { isObject, merge } from "./merge.js"

const names = ["defaults", "user", "project", "env"]
const at = (node, path) => path.reduce((node, key) => (node && Object.hasOwn(node, key) ? node[key] : undefined), node)

export function resolve(layers) {
  return names.reduce((result, name) => merge(result, layers[name]), {})
}

export function explain(layers, path) {
  const keys = path.split(".")
  const value = at(resolve(layers), keys)
  if (value === undefined) return undefined
  const layer = names.findLast((name) => {
    const own = at(layers[name], keys)
    return own !== undefined && own !== null && (!isObject(own) || Object.keys(own).length > 0)
  })
  return { value, layer }
}
