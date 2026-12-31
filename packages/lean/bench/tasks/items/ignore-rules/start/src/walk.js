import { compile } from "./pattern.js"

export function walk(files) {
  const rules = (files[".ignore"] ?? "").split("\n").filter(Boolean).map(compile)
  return Object.keys(files)
    .filter((path) => !rules.some((rule) => rule.test(path)))
    .sort()
}
