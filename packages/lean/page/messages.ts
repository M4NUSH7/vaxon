import type { Line } from "../src/lines.js"
import type { Fact, MemoryState, PageData } from "../src/services.js"

/** What the page asks for first: everything about a project except the lines of its sessions. */
export interface Overview extends Omit<PageData, "memory"> {
  /** What works but is worth telling, one line each. */
  readonly notes: readonly string[]
  /** Empty without a subscription, and when it did not answer. */
  readonly allowances: readonly Allowance[]
  readonly gaps: readonly Gap[]
  readonly memory: MemoryState & { readonly list: readonly (Fact & { readonly endedAt?: number })[] }
}

/** Lines that are missing from the file of a session: the numbers of the first and the last one. */
export interface Gap {
  readonly session: string
  readonly from: number
  readonly to: number
}

/** One line of the live stream. After `ready` nothing is missed, so whatever was read before has to be read again. */
export type Message =
  | { readonly type: "ready" }
  | { readonly type: "line"; readonly line: Line }
  | { readonly type: "settings" }

export interface Project {
  readonly directory: string
  readonly name: string
}

/** One window of a subscription; the browser cannot import the engine's own type. */
export interface Allowance {
  readonly providerID: string
  readonly window: "rolling" | "weekly" | "monthly"
  /** How full it is, 0 to 1. */
  readonly used: number
  readonly resetsAt?: number
}
