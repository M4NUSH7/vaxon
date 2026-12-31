export function createHistory() {
  const done = []
  let undone = []
  let open
  return {
    push(edit, time) {
      undone = []
      const typed = edit.removed === "" && edit.added.length === 1 && edit.added !== "\n"
      const last = done.at(-1)
      if (typed && open !== undefined && time - open < 500 && edit.at === last.at + last.added.length)
        last.added += edit.added
      else done.push({ ...edit })
      open = typed ? time : undefined
    },
    undo() {
      const edit = done.pop()
      if (edit) undone.push(edit)
      open = undefined
      return edit
    },
    redo() {
      const edit = undone.pop()
      if (edit) done.push(edit)
      open = undefined
      return edit
    },
  }
}
