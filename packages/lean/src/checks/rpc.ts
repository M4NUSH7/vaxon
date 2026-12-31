export * as LeanChecksRpc from "./rpc.js"

import { Rpc } from "@vaxon/schema/rpc"
import { Schema } from "effect"

// [SOT:rpc:receipt] tells the interfaces the line of a final receipt; it is never part of what the model reads
export const Definition = Rpc.define({
  id: "vaxon.checks",
  methods: {},
  events: {
    receipt: { schema: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String, line: Schema.String })) },
  },
})

/** The type under which the event stream carries it. */
export const RECEIPT = `rpc.${Definition.id}.receipt`
