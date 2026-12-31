export * as LeanPageAddress from "./lean-page"

import { LeanPages } from "@vaxon/lean/pages"
import { LeanPage } from "@vaxon/lean/page"
import { authorizedRequest } from "@vaxon/server/middleware/authorization"
import { Effect, Option } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { createHash } from "node:crypto"

const SHELL = "/observability"
const DATA = "/api/observability/"

// [SOT:seam:page] the page's address, in front of the web interface; without a project that shows it nothing changes
export const handler =
  (password: string, page: LeanPages.Page = LeanPage.page) =>
  <E, R>(next: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const url = URL.parse(request.url, "http://localhost")
      const shell = url?.pathname === SHELL
      if (!url || (!shell && !url.pathname.startsWith(DATA)) || !LeanPages.projects().size) return yield* next
      if (!fromThisComputer(request)) return empty(403)
      if (shell) {
        if (request.method !== "GET" && request.method !== "HEAD") return empty(405)
        return respond(yield* page.shell())
      }
      // Without a challenge, so that the page can show its own sign-in instead of the browser's.
      if (!(yield* authorizedRequest(request, { username: "vaxon", password: Option.some(password) })))
        return empty(401)
      const answer = yield* page.data({
        method: request.method,
        path: url.pathname.slice(DATA.length),
        query: url.searchParams,
        body: request.method === "GET" || request.method === "HEAD" ? "" : yield* request.text,
      })
      return answer ? respond(answer) : empty(404)
    })

/** The connection comes from this computer and names it: that keeps out tunnels and names pointed at this computer. */
function fromThisComputer(request: HttpServerRequest.HttpServerRequest) {
  const peer = Option.getOrUndefined(request.remoteAddress)
  if (peer === undefined || !/^(127\.|::1$|::ffff:127\.)/.test(peer)) return false
  if (["forwarded", "x-forwarded-for", "x-forwarded-host"].some((name) => request.headers[name] !== undefined))
    return false
  const host = request.headers.host ?? ""
  if (!/^(127(\.\d{1,3}){3}|localhost|\[::1\])(:\d+)?$/i.test(host)) return false
  const origin = request.headers.origin
  return origin === undefined || URL.parse(origin)?.host === host.toLowerCase()
}

const empty = (status: number) => HttpServerResponse.empty({ status, headers: { "cache-control": "no-store" } })

function respond(answer: LeanPages.Answer) {
  const options = {
    status: answer.status ?? 200,
    contentType: answer.type,
    headers: {
      "cache-control": "no-store",
      "content-security-policy": policy(typeof answer.body === "string" ? answer.body : ""),
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  }
  if (typeof answer.body === "string") return HttpServerResponse.text(answer.body, options)
  if (answer.body instanceof Uint8Array) return HttpServerResponse.uint8Array(answer.body, options)
  return HttpServerResponse.stream(answer.body, options)
}

/** The page is one file: only its own inline scripts run, and it talks to this server only. */
function policy(html: string) {
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(
    (match) => ` 'sha256-${createHash("sha256").update(match[1]!).digest("base64")}'`,
  )
  return `default-src 'none'; script-src 'self'${scripts.join("")}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
}
