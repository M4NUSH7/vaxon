export * as Stable from "./stable"

import type { FakeProvider } from "../../../src/testing/provider"

/** Names what a provider can no longer take from its cache: all but new messages at the end has to stay the same. */
export function changed(before: FakeProvider.Body, after: FakeProvider.Body): readonly string[] {
  const { messages: earlier = [], ...fixed } = before
  const { messages: later = [], ...next } = after
  const parts = [...new Set([...Object.keys(fixed), ...Object.keys(next)])]
  return [
    ...parts.filter((part) => JSON.stringify(fixed[part]) !== JSON.stringify(next[part])),
    ...earlier.flatMap((message, index) =>
      JSON.stringify(message) === JSON.stringify(later[index]) ? [] : [`messages[${index}] (${message.role})`],
    ),
  ]
}

/** The same for each request of one session and the one before it. */
export const throughout = (requests: readonly FakeProvider.Request[]) =>
  requests
    .slice(1)
    .flatMap((request, index) =>
      changed(requests[index]!.body, request.body).map((part) => `request ${index + 1}: ${part}`),
    )
