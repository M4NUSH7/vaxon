import { createStore } from "./store.js"

export const save = (store) => JSON.stringify({ version: 1, notes: store.list() })

export const restore = (text) => createStore(JSON.parse(text).notes)
