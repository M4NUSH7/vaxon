export * as LeanTyped from "./typed.js"

import type { TextareaRenderable } from "@opentui/core"
import type { VaxonClient } from "@vaxon/client/promise"
import { LeanRpc } from "./rpc.js"

/** Stand in for what a person did not type, so that the rest cannot read as another sentence. */
export const PASTED = "[pasted]"
export const FILLED = "[filled in]"

/** Carries the id of the message a slash command becomes; the engine picks its own id without it. */
export const HEADER = "x-vaxon-message-id"

/** A terminal without paste marks sends a paste as keys, all at once. No person types this many between two ticks. */
const BURST = 12

// Where a character comes from: a number above zero is the tick it was typed in.
const BLANK = 0
const FROM_FILL = -1
const FROM_PASTE = -2

interface Track {
  text: string
  /** One entry per character of `text`. */
  from: number[]
  tick: number
  ticking: boolean
}

const tracks = new WeakMap<TextareaRenderable, Track>()

// [SOT:seam:typed] knows which text of a prompt box came from its keys; everything else counts as not typed
export function follow(area: TextareaRenderable) {
  if (tracks.has(area)) return
  const track: Track = { text: "", from: [], tick: 1, ticking: false }
  tracks.set(area, track)
  update(area, track, () => FROM_FILL)
  const press = area.handleKeyPress
  let pressing = false
  area.handleKeyPress = (key) => {
    update(area, track, () => FROM_FILL)
    pressing = true
    let handled: boolean
    try {
      handled = press.call(area, key)
    } finally {
      pressing = false
    }
    // A key can also undo or replace, so only the character of the key itself counts.
    const typed = key.name === "space" ? " " : key.sequence
    update(area, track, (inserted) => (inserted === typed ? track.tick : FROM_FILL))
    if (!track.ticking) {
      track.ticking = true
      setTimeout(() => {
        track.tick += 1
        track.ticking = false
      }, 0)
    }
    return handled
  }
  const insert = area.insertText
  area.insertText = (text) => {
    if (!pressing) cut(area, track)
    insert.call(area, text)
  }
  // History, drafts, --prompt and the external editor replace the whole text.
  const set = area.setText
  area.setText = (...input) => {
    set.apply(area, input)
    track.text = area.plainText
    track.from = new Array<number>(track.text.length).fill(FROM_FILL)
  }
}

/** Called after a paste was inserted. */
export function pasted(area: TextareaRenderable) {
  const track = tracks.get(area)
  if (track && !area.isDestroyed) update(area, track, () => FROM_PASTE)
}

/** What the person typed, with a mark for each other part; nothing when no word was typed. */
export function text(area: TextareaRenderable | undefined) {
  const track = area && tracks.get(area)
  if (!track || area.isDestroyed) return
  update(area, track, () => FROM_FILL)
  const perTick = new Map<number, number>()
  for (const from of track.from) perTick.set(from, (perTick.get(from) ?? 0) + 1)
  const source = (from: number) => (from > 0 && perTick.get(from)! > BURST ? FROM_PASTE : Math.min(from, BLANK))
  const parts: { from: number; text: string }[] = []
  for (const [index, value] of track.from.entries()) {
    const from = source(value)
    const last = parts.at(-1)
    if (last?.from === from) last.text += track.text[index]
    else parts.push({ from, text: track.text[index]! })
  }
  if (!parts.some((part) => part.from === BLANK && /\S/.test(part.text))) return
  return parts
    .map((part) =>
      part.from === BLANK
        ? part.text
        : part.text.replace(/\S(?:[\s\S]*\S)?/, part.from === FROM_PASTE ? PASTED : FILLED),
    )
    .join("")
}

/** Forgets the selected text that is about to be replaced, so that nothing of it is found again in the new text. */
function cut(area: TextareaRenderable, track: Track) {
  const range = area.getSelection()
  if (!range) return
  update(area, track, () => FROM_FILL)
  // The box counts in columns, the track in characters.
  const start = area.getTextRange(0, range.start).length
  const end = start + area.getTextRange(range.start, range.end).length
  track.text = track.text.slice(0, start) + track.text.slice(end)
  track.from.splice(start, end - start)
}

/** Finds the one region that changed since the last look and notes where its new text comes from. */
function update(area: TextareaRenderable, track: Track, source: (inserted: string) => number) {
  const before = track.text
  const after = area.plainText
  if (after === before) return
  const shorter = Math.min(before.length, after.length)
  let head = 0
  while (head < shorter && before[head] === after[head]) head += 1
  let tail = 0
  while (tail < shorter - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1
  // Both halves of a character outside the basic plane have one source.
  if (/[\uD800-\uDBFF]/.test(after[head - 1] ?? "")) head -= 1
  if (/[\uDC00-\uDFFF]/.test(after[after.length - tail] ?? "")) tail -= 1
  const inserted = after.slice(head, after.length - tail)
  // White space alone holds no word, such as a new line from a key binding.
  const from = /\S/.test(inserted) ? source(inserted) : BLANK
  track.text = after
  track.from = [
    track.from.slice(0, head),
    new Array<number>(inserted.length).fill(from),
    track.from.slice(before.length - tail),
  ].flat()
}

export interface Mark {
  readonly sessionID: string
  readonly messageID: string
  readonly text: string
  readonly directory?: string
}

// [SOT:seam:typed-send] tells the log what was typed, before the message goes out; it neither fails nor waits for long
export async function send(client: Pick<VaxonClient, "rpc">, mark: Mark, waitMs = 1_000) {
  const { directory, ...input } = mark
  const signal = AbortSignal.timeout(waitMs)
  const late = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
  const sent = (async () => {
    await client
      .rpc(LeanRpc.Definition)
      .typed(input, { signal, ...(directory === undefined ? {} : { location: { directory } }) })
  })().catch(() => undefined)
  await Promise.race([sent, late])
}
