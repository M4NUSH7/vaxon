import assert from "node:assert/strict"
import { createStore } from "./src/store.js"

const store = createStore()
store.add("Call the bank")
store.archive(1, 5)
assert.deepEqual(store.list(), [], "an archived note is left out of the list")
