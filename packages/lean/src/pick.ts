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

/** The model a header names; nothing for an unusable value. */
export const read = Option.liftThrowable((value: string) =>
  Schema.decodeUnknownSync(ModelName)(decodeURIComponent(value)),
)
