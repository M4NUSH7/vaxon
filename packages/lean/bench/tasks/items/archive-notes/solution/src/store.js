export function createStore(notes = []) {
  const all = new Map(notes.map((note) => [note.id, { archivedAt: null, ...note }]))
  let next = Math.max(0, ...all.keys()) + 1
  const get = (id) => {
    const note = all.get(id)
    if (!note) throw new Error(`no note ${id}`)
    return note
  }
  return {
    add(text) {
      const note = { id: next++, text, archivedAt: null }
      all.set(note.id, note)
      return note.id
    },
    archive(id, at) {
      get(id).archivedAt ??= at
    },
    restore(id) {
      get(id).archivedAt = null
    },
    list: ({ archived = false } = {}) => [...all.values()].filter((note) => (note.archivedAt !== null) === archived),
    all: () => [...all.values()],
  }
}
