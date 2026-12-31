export * as LeanRpc from "./rpc.js"

import { Rpc } from "@vaxon/schema/rpc"
import { Schema } from "effect"
import { Receipt, TaskKind } from "./lines.js"
import { Settings } from "./settings.js"
import { Question } from "./trust/index.js"

const Route = Schema.Struct({
  session: Schema.String,
  model: Schema.String,
  pickedBy: Schema.Literals(["user", "agent_file", "fixed", "risk", "router", "escalation"]),
  why: Schema.String,
  taskKind: TaskKind,
  risk: Schema.Literals(["normal", "high"]),
  at: Schema.Finite,
  decisionId: Schema.optionalKey(Schema.String),
  leftOut: Schema.optionalKey(Schema.String),
})

const Current = Schema.Struct({
  settings: Settings,
  /** The section of the user's own file as it stands, without the defaults and without anything of a project. */
  own: Schema.Record(Schema.String, Schema.Unknown),
  /** Refused values, one line each. */
  problems: Schema.Array(Schema.String),
  /** The project settings that wait for a yes; absent when there are none or they have it. */
  question: Schema.optionalKey(Question),
})

// [SOT:rpc:lean] what the terminal interface asks the engine for; no model can call it
export const Definition = Rpc.define({
  id: "vaxon.lean",
  methods: {
    settings: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Current),
    },
    /** Writes one setting to a file, or removes it when there is no value. A refusal changes nothing and is explained. */
    set: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          target: Schema.Literals(["user", "project"]),
          path: Schema.NonEmptyArray(Schema.String),
          value: Schema.optional(Schema.Json),
        }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Struct({ problems: Schema.Array(Schema.String) })),
    },
    /** The yes to exactly the files that were shown. False when they changed since: then there is a new question. */
    allow: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ hash: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ allowed: Schema.Boolean })),
    },
    /** What a person typed for one message, sent by a prompt box before the message, and only while the log is on. */
    typed: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ sessionID: Schema.String, messageID: Schema.String, text: Schema.String }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Struct({})),
    },
    /** Gives the choice of the model back to the router, from the next message of this session on. */
    release: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({})),
    },
    /** What /route, /receipt and /memory show. */
    status: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.optionalKey(Schema.String) })),
      output: Schema.toStandardSchemaV1(
        Schema.Struct({
          route: Schema.NullOr(Route),
          /** The model picked by hand that holds in this session; absent while the router chooses. */
          picked: Schema.optionalKey(Schema.String),
          receipt: Schema.NullOr(Receipt),
          memory: Schema.Struct({
            facts: Schema.Finite,
            rejected: Schema.Finite,
            lastWrite: Schema.optionalKey(Schema.Finite),
            intact: Schema.Boolean,
          }),
          spentUsd: Schema.Finite,
        }),
      ),
    },
  },
  events: {
    changed: { schema: Schema.toStandardSchemaV1(Schema.Struct({})) },
  },
})
