import assert from "node:assert/strict"
import { createEditor } from "./src/editor.js"

const editor = createEditor({ now: () => 0 })
editor.insert(0, "note")
editor.remove(0, 2)
editor.undo()
assert.equal(editor.text(), "note", "a removal can be undone")
