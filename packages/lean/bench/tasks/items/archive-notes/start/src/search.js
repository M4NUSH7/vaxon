export function search(store, word) {
  return store.list().filter((note) => note.text.toLowerCase().includes(word.toLowerCase()))
}
