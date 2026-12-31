import { Effect } from "effect"
import { type Entry, LeanAskSources } from "../../../src/ask/sources/index"

/** A new source is one line in the list; it is loaded into the server before it starts. */
;(LeanAskSources.ALL as Entry[]).push({
  make: () => ({
    name: "recipes",
    holds: "the recipes of the kitchen",
    find: () =>
      Effect.succeed({
        passages: [{ ref: "recipes:soup", firstLine: 7, text: "Boil the soup for 40 minutes" }],
        notSearched: [],
      }),
  }),
})
