export function createHistory() {
  const done = []
  const undone = []
  return {
    push: (edit) => done.push(edit),
    undo() {
      const edit = done.pop()
      if (edit) undone.push(edit)
      return edit
    },
    redo() {
      const edit = undone.pop()
      if (edit) done.push(edit)
      return edit
    },
  }
}
