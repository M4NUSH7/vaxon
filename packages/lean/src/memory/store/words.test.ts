import { expect, test } from "bun:test"
import { LeanMemoryWords } from "./words"

test("common and short words go, names and paths stay whole", () => {
  expect(LeanMemoryWords.keywords("Use the snake_case names in src/lib.rs and Foo::bar, not TabWidth!")).toEqual([
    "use",
    "snake_case",
    "names",
    "src/lib.rs",
    "foo::bar",
    "tabwidth",
  ])
  expect(LeanMemoryWords.keywords("one-two ./three/ e.g four four")).toEqual(["one", "two", "three", "e.g", "four"])
  expect(LeanMemoryWords.keywords(Array.from({ length: 50 }, (_, i) => `word${i}`).join(" "))).toHaveLength(32)
})

test("a search quotes every word, and is nothing without one", () => {
  expect(LeanMemoryWords.query("tabs in Go files")).toBe('"tabs" OR "files"')
  expect(LeanMemoryWords.query("a of it")).toBeUndefined()
})

test("only the same words are the same fact", () => {
  expect(LeanMemoryWords.same("Use  tabs.", " Use tabs")).toBe(true)
  for (const [left, right] of [
    ["Use C++", "Use C"],
    ["Keep x > 5", "Keep x < 5"],
    ["Call GET", "Call get"],
  ])
    expect(LeanMemoryWords.same(left, right)).toBe(false)
})
