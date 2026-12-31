import { createHistory } from "./history.js"

export function createEditor({ now }) {
  let text = ""
  const history = createHistory()
  const splice = (at, length, insert) => (text = text.slice(0, at) + insert + text.slice(at + length))
  const edit = (at, length, added) => {
    if (!Number.isInteger(at) || !Number.isInteger(length) || at < 0 || length < 0 || at + length > text.length)
      throw new RangeError("outside the text")
    if (!length && !added) return
    history.push({ at, removed: text.slice(at, at + length), added }, now())
    splice(at, length, added)
  }
  return {
    insert: (at, value) => edit(at, 0, value),
    remove: (at, length) => edit(at, length, ""),
    undo() {
      const step = history.undo()
      if (step) splice(step.at, step.added.length, step.removed)
      return Boolean(step)
    },
    redo() {
      const step = history.redo()
      if (step) splice(step.at, step.removed.length, step.added)
      return Boolean(step)
    },
    text: () => text,
  }
}
