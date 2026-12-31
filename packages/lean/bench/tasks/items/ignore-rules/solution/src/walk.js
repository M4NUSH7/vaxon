import { compile } from "./pattern.js"

export function walk(files) {
  const rules = new Map()
  const rulesOf = (folder) => {
    if (!rules.has(folder))
      rules.set(folder, (files[`${folder}.ignore`] ?? "").split(/\r?\n/).map(compile).filter(Boolean))
    return rules.get(folder)
  }
  const ignored = (path, isFolder) => {
    const names = path.split("/")
    let out = false
    for (let depth = 0; depth < names.length; depth++) {
      const folder = names.slice(0, depth).map((name) => `${name}/`).join("")
      const rest = names.slice(depth).join("/")
      for (const rule of rulesOf(folder))
        if ((isFolder || !rule.foldersOnly) && rule.pattern.test(rest)) out = !rule.negated
    }
    return out
  }
  return Object.keys(files)
    .filter((path) => {
      const names = path.split("/")
      return !names.some((_, i) => ignored(names.slice(0, i + 1).join("/"), i < names.length - 1))
    })
    .sort()
}
