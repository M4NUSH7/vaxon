import { findOccurrences, matchView, missHint } from "./match.js"

export interface Change {
  readonly oldString: string
  readonly newString: string
  readonly replaceAll?: boolean
}

export type Applied =
  | { readonly ok: true; readonly text: string; readonly replacements: number }
  /** `index` is the place of the refused change in the list; `hint` shows file text. */
  | { readonly ok: false; readonly index: number; readonly reason: string; readonly hint?: string }

/** Why a change can be refused without looking at the file. */
export function refusal(change: Change) {
  if (change.oldString === "") return "oldString must not be empty. Use write to create or overwrite a file."
  if (change.oldString === change.newString) return "No changes to apply: oldString and newString are identical."
}

/** Makes the changes one after the other; each one sees what the earlier ones left. */
export function apply(source: string, changes: readonly Change[]): Applied {
  let text = source
  let replacements = 0
  for (const [index, change] of changes.entries()) {
    // Strings that differ only in \r ask to change line endings themselves, so they apply to the exact bytes.
    const endingsOnly = change.oldString.replaceAll("\r", "") === change.newString.replaceAll("\r", "")
    const { matches, replace } = endingsOnly
      ? { matches: findOccurrences(text, change.oldString), replace: () => change.newString }
      : matchView(text, change.oldString, change.newString)
    if (matches.length === 0)
      return {
        ok: false,
        index,
        reason: "Could not find oldString. It must match exactly, including whitespace and indentation.",
        hint: missHint(text, change.oldString, change.newString),
      }
    if (matches.length > 1 && change.replaceAll !== true)
      return {
        ok: false,
        index,
        reason: `Found ${matches.length} matches for oldString, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true to replace every occurrence.`,
      }
    const selected = change.replaceAll === true ? matches : matches.slice(0, 1)
    const next = [
      ...selected.flatMap((match, at) => [text.slice(selected[at - 1]?.end ?? 0, match.start), replace(match)]),
      text.slice(selected.at(-1)!.end),
    ].join("")
    if (next === text)
      return {
        ok: false,
        index,
        reason: endingsOnly
          ? "No changes to apply: the file already has those line endings."
          : "No changes to apply: the edit leaves the file unchanged. Line endings follow the file; to change them, write \\r explicitly in oldString or newString.",
      }
    text = next
    replacements += selected.length
  }
  return { ok: true, text, replacements }
}
