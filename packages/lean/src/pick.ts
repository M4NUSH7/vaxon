export * as LeanPick from "./pick.js"

import { Option, Schema } from "effect"
import { ModelName } from "./settings.js"

export interface Model {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

/** Travels with a message whose model was picked by hand. Without it an earlier pick of the session stays. */
export const HEADER = "x-vaxon-picked-model"

/** The way the settings name a model: `provider/model#effort`. */
export const name = (model: Model) =>
  `${model.providerID}/${model.id}${model.variant && model.variant !== "default" ? `#${model.variant}` : ""}`

// [SOT:seam:pick] tells the router that the user picked this model by hand, in the same request as the message
export const headers = (model: Model) => ({ [HEADER]: encodeURIComponent(name(model)) })

/** Kept for a session that has no pick of its own, so that none of the session it came from counts for it. */
export const NONE = ""

/** Kept instead of a pick that was given back to the router. No name of a model starts with a slash. */
export const released = (model: string) => `/${model}`

/** The pick that a kept value stands for; nothing for a session without one. */
export const held = (kept: string) => (kept === NONE || kept.startsWith("/") ? undefined : kept)

/** The model a header names; nothing for an unusable value. */
export const read = Option.liftThrowable((value: string) =>
  Schema.decodeUnknownSync(ModelName)(decodeURIComponent(value)),
)
