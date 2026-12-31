import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const make = async () => {
  const clock = { at: 0 }
  const editor = (await load("src/editor.js")).createEditor({ now: () => clock.at })
  const type = (word, gap = 100) => {
    for (const letter of word) {
      clock.at += gap
      editor.insert(editor.text().length, letter)
    }
  }
  return { clock, editor, type }
}

await check({
  "a removal comes back": async () => {
    const { editor } = await make()
    editor.insert(0, "hello")
    editor.remove(1, 3)
    editor.undo()
    assert.equal(editor.text(), "hello")
    editor.redo()
    assert.equal(editor.text(), "ho")
  },
  "a new edit discards the redo": async () => {
    const { editor } = await make()
    editor.insert(0, "ab")
    editor.undo()
    editor.insert(0, "xy")
    assert.equal(editor.redo(), false)
    editor.undo()
    assert.equal(editor.undo(), false)
  },
  "typing is one step until a pause or a line break": async () => {
    const { editor, type } = await make()
    type("ab")
    type("c", 499)
    type("d", 500)
    type("\nef")
    const seen = []
    while (editor.undo()) seen.push(editor.text())
    assert.deepEqual(seen, ["abcd\n", "abcd", "abc", ""])
  },
  "typing elsewhere or after an undo starts a new step": async () => {
    const { editor, type } = await make()
    type("ab")
    editor.insert(0, "z")
    editor.undo()
    assert.equal(editor.text(), "ab")
    type("c")
    editor.undo()
    assert.equal(editor.text(), "ab")
  },
  "empty and outside edits": async () => {
    const { editor, type } = await make()
    type("ab")
    editor.insert(1, "")
    editor.remove(0, 0)
    type("c")
    for (const bad of [() => editor.insert(9, "x"), () => editor.remove(2, 5), () => editor.remove(-1, 1)])
      assert.throws(bad, RangeError)
    editor.undo()
    assert.equal(editor.text(), "")
  },
})
