const literal = (text) => text.replace(/[.+^${}()|[\]\\]/g, "\\$&")

export function compile(line) {
  if (!line || line.startsWith("#")) return undefined
  const negated = line.startsWith("!")
  let body = negated ? line.slice(1) : line
  const foldersOnly = body.endsWith("/")
  if (foldersOnly) body = body.slice(0, -1)
  const anchored = body.includes("/")
  body = body.replace(/^\//, "")
  const parts = body.split("/")
  const source = parts
    .map((part, i) => {
      const last = i === parts.length - 1
      if (part === "**") return last ? ".*" : "(?:[^/]+/)*"
      return literal(part).replaceAll("*", "[^/]*").replaceAll("?", "[^/]") + (last ? "" : "/")
    })
    .join("")
  return { negated, foldersOnly, pattern: new RegExp(`^${anchored ? "" : "(?:[^/]+/)*"}${source}$`) }
}
