import { compare, match, segments } from "./match.js"

export function createRouter() {
  const routes = []
  return {
    add(method, pattern, handler) {
      routes.push({ method, wanted: segments(pattern), handler })
      routes.sort((a, b) => compare(a.wanted, b.wanted))
    },
    handle({ method, url }) {
      const [path] = url.split(/[?#]/)
      let got
      try {
        got = segments(path).map(decodeURIComponent)
      } catch {
        return { status: 400 }
      }
      const fitting = routes.flatMap((route) => {
        const params = match(route.wanted, got)
        return params ? [{ ...route, params }] : []
      })
      if (!fitting.length) return { status: 404 }
      const found =
        fitting.find((route) => route.method === method) ??
        (method === "HEAD" ? fitting.find((route) => route.method === "GET") : undefined)
      if (!found) return { status: 405, allow: [...new Set(fitting.map((route) => route.method))].sort() }
      const query = Object.fromEntries(new URLSearchParams(url.split("#")[0].slice(path.length + 1)))
      return { status: 200, body: found.handler({ params: found.params, query }) }
    },
  }
}
