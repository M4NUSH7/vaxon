import { createHistory } from "./history.js"

export function createEditor() {
  let text = ""
  const history = createHistory()
  const splice = (at, length, insert) => (text = text.slice(0, at) + insert + text.slice(at + length))
  return {
    insert(at, value) {
      splice(at, 0, value)
      history.push({ at, removed: 0, added: value })
    },
    remove(at, length) {
      history.push({ at, removed: length, added: "" })
      splice(at, length, "")
    },
    undo() {
      const edit = history.undo()
      if (edit) splice(edit.at, edit.added.length, "")
      return Boolean(edit)
    },
    redo() {
      const edit = history.redo()
      if (edit) splice(edit.at, edit.removed, edit.added)
      return Boolean(edit)
    },
    text: () => text,
  }
}
