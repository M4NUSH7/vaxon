import { match } from "./match.js"

export function createRouter() {
  const routes = []
  return {
    add(method, pattern, handler) {
      routes.push({ method, pattern, handler })
    },
    handle({ method, url }) {
      for (const route of routes) {
        const params = route.method === method && match(route.pattern, url)
        if (params) return { status: 200, body: route.handler({ params, query: {} }) }
      }
      return { status: 404 }
    },
  }
}
