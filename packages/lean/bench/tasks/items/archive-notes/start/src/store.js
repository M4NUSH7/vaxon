export function createStore(notes = []) {
  const all = new Map(notes.map((note) => [note.id, { ...note }]))
  let next = Math.max(0, ...all.keys()) + 1
  return {
    add(text) {
      const note = { id: next++, text }
      all.set(note.id, note)
      return note.id
    },
    list: () => [...all.values()],
  }
}
