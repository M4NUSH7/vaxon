export function search(store, word, { archived = false } = {}) {
  const notes = archived ? store.all() : store.list()
  return notes.filter((note) => note.text.toLowerCase().includes(word.toLowerCase()))
}
