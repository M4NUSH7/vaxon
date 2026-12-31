import { Option, Schema } from "effect"

declare const VAXON_VERSION: string
declare const VAXON_CHANNEL: string
declare const VAXON_ARTIFACT: string
declare const VAXON_RELEASE_HIGHLIGHTS: string

const version = typeof VAXON_VERSION === "string" ? VAXON_VERSION : "local"
const channel = typeof VAXON_CHANNEL === "string" ? VAXON_CHANNEL : "local"
const artifact = typeof VAXON_ARTIFACT === "string" ? VAXON_ARTIFACT : "cli"
// Stable release builds embed the release notes' Highlights; every other build has none.
const highlights =
  typeof VAXON_RELEASE_HIGHLIGHTS === "string"
    ? Option.getOrElse(
        Schema.decodeUnknownOption(
          Schema.fromJsonString(Schema.Array(Schema.Struct({ title: Schema.String, body: Schema.String }))),
        )(VAXON_RELEASE_HIGHLIGHTS),
        () => [],
      )
    : []

export {
  version as VAXON_VERSION,
  channel as VAXON_CHANNEL,
  artifact as VAXON_ARTIFACT,
  highlights as VAXON_HIGHLIGHTS,
}
export const VAXON_LOCAL = channel === "local"
