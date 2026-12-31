import type { Allowance, Message, Overview, Project } from "../messages"
import type { Line } from "../../src/lines"

/** An answer that is not a success; 0 means that the tool did not answer. */
export class RefusedError extends Error {
  constructor(readonly status: number) {
    super(`refused with ${status}`)
  }
}

// The key opens the whole tool, so it lives in this variable only and is gone when the page closes.
let authorization: string | undefined

/** Trades the code of the link for a key; false means that the page needs a new link. */
export async function signIn() {
  const code = new URLSearchParams(location.hash.slice(1)).get("pair")
  if (!code) return authorization !== undefined
  history.replaceState(null, "", location.pathname)
  const response = await fetch(`/auth/connect/${encodeURIComponent(code)}`, { headers: { accept: "application/json" } })
  if (!response.ok) return false
  const { token } = (await response.json()) as { token: string }
  authorization = `Basic ${btoa(`vaxon:${token}`)}`
  return true
}

async function request(path: string, query: Record<string, string> = {}, init: RequestInit = {}) {
  const url = `/api/observability/${path}?${new URLSearchParams(query)}`
  const response = await fetch(url, { ...init, headers: { authorization: authorization ?? "" } }).catch((error) => {
    if (init.signal?.aborted) throw error
    throw new RefusedError(0)
  })
  if (!response.ok) throw new RefusedError(response.status)
  return response
}

const read = async <A>(path: string, query?: Record<string, string>) =>
  (await request(path, query)).json() as Promise<A>

export const projects = () => read<Project[]>("projects")
export const overview = (project: string) => read<Overview>("overview", { project })
export const allowance = (project: string) => read<Allowance[]>("allowance", { project })
export const lines = async (project: string, session: string) =>
  (await read<{ lines: Line[] }>("lines", { project, session })).lines

export const look = async (project: string, path: readonly string[], value: unknown) => {
  const response = await request("look", { project }, { method: "POST", body: JSON.stringify({ path, value }) })
  return ((await response.json()) as { problems: string[] }).problems
}

/** Hands over every message until the stream ends; a stream that stays silent for 30 seconds counts as ended. */
export async function follow(project: string, signal: AbortSignal, handle: (message: Message) => void) {
  const silent = new AbortController()
  const wait = () => setTimeout(() => silent.abort(), 30_000)
  let timer = wait()
  try {
    const response = await request("live", { project }, { signal: AbortSignal.any([signal, silent.signal]) })
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let rest = ""
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      clearTimeout(timer)
      timer = wait()
      const parts = (rest + decoder.decode(value, { stream: true })).split("\n")
      rest = parts.pop() ?? ""
      for (const part of parts) if (part) handle(JSON.parse(part) as Message)
    }
  } finally {
    clearTimeout(timer)
  }
}
