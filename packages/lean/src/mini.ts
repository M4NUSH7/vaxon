export * as LeanMini from "./mini.js"

import type { VaxonClient } from "@vaxon/client/promise"
import { LeanRpc } from "./rpc.js"
import type { Settings } from "./settings.js"
import { LeanTyped } from "./typed.js"

type Client = Pick<VaxonClient, "rpc">

/** The prompt box and the connection of the small interface meet here only; one process has one of each. */
const shared = { log: false }

/** Goes with a prompt to its connection: what the person typed, and nothing at all while the log is not known to be on. */
export function typed(area: Parameters<typeof LeanTyped.text>[0]) {
  const text = shared.log ? LeanTyped.text(area) : undefined
  return text === undefined ? {} : { typed: text }
}

const unavailable = (error: unknown) =>
  typeof error === "object" && error !== null && "type" in error && error.type === "rpc.unavailable"

// [SOT:seam:mini] what the small interface knows of the settings; it asks beside its work and never waits for the answer
export function link(directory?: string) {
  const state = { settings: undefined as Settings | undefined, turn: 0 }
  shared.log = false
  const know = (settings: Settings | undefined) => {
    state.settings = settings
    shared.log = settings?.log.enabled === true
  }
  const ask = async (client: Client, turn: number) => {
    const options = directory === undefined ? undefined : { location: { directory } }
    // A project that is still loading answers a moment later.
    for (let left = 100; left > 0 && turn === state.turn; left--) {
      const answer = await client
        .rpc(LeanRpc.Definition)
        .settings({}, options)
        .catch((error: unknown) => (unavailable(error) ? "later" : undefined))
      if (turn !== state.turn) return
      if (answer !== "later") return know(answer?.settings)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  return {
    refresh: (client: Client) => {
      void ask(client, ++state.turn).catch(() => know(undefined))
    },
    /** Whether the mark was sent: only while the log is on. */
    typed: async (client: Client, mark: Omit<LeanTyped.Mark, "directory" | "text"> & { readonly text?: string }) => {
      const { text, ...ids } = mark
      if (!text || !state.settings?.log.enabled) return false
      await LeanTyped.send(client, { ...ids, text, ...(directory === undefined ? {} : { directory }) })
      return true
    },
  }
}
