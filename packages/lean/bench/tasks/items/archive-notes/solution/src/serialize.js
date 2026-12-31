import { createStore } from "./store.js"

export const save = (store) => JSON.stringify({ version: 2, notes: store.all() })

export function restore(text) {
  const data = JSON.parse(text)
  if (data.version > 2) throw new Error("saved by a newer version")
  return createStore(data.notes)
}
