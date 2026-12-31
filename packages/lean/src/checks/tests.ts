export * as ChecksTests from "./tests.js"

import path from "node:path"
import type { Snapshot } from "./files.js"

const CODE = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|kts|cs|php|swift|scala|ex|exs|c|cc|cpp)$/u
const TEST_NAME = /(?:\.(?:test|spec)\.[^/]+|_(?:test|spec)\.[^/.]+|(?:^|\/)test_[^/]+\.py|(?:Test|Tests)\.(?:java|kt|cs))$/u
const TEST_FOLDER = /(?:^|\/)(?:tests?|__tests__|spec)\//u

export const isTest = (name: string) => TEST_NAME.test(name) || (TEST_FOLDER.test(name) && CODE.test(name))

/** A block comment counts only at the start of a line: `/*` elsewhere may be part of a string. */
const COMMENTS = /^[ \t]*\/\*[\s\S]*?\*\/|^\s*(?:\/\/|#(?!\[)).*$/gmu
const TESTS = /\b(?:it|test)\s*\(\s*["'`]|\bdef test_\w+|\bfunc Test\w*|#\[(?:\w+::)?test\]|@Test\b/gu
const COUNTED = [
  ["fewer tests", TESTS],
  ["fewer assertions", /\bexpect\s*\(|\bassert\w*[\s(!.]|\bt\.(?:Error|Fatal)f?\(|\brequire\.\w+\(/gu],
] as const
const SKIPS =
  /\b(?:it|test|describe)\.(?:skip|only|todo|skipIf|failing)\b|\bx(?:it|describe|test)\s*\(|@pytest\.mark\.(?:skip|xfail)|\bt\.Skip(?:Now|f)?\(|#\[ignore|@(?:Disabled|Ignore)\b/gu

const count = (text: string, pattern: RegExp) => text.replace(COMMENTS, "").match(pattern)?.length ?? 0

/** Test files that were removed or check less than before, each with what happened to it. */
export function weakened(before: Snapshot, after: Snapshot): readonly string[] {
  const added = [...after].filter(([name]) => !before.has(name) && isTest(name))
  const same = new Set(added.map(([, file]) => file.hash))
  const removed = new Set([...before].flatMap(([name, file]) => (after.has(name) ? [] : [file.hash])))
  /** New files that are no exact copy of a removed one; each can stand for one file that moved and changed. */
  const open = added.filter(([, file]) => !removed.has(file.hash))
  const moved = (name: string, text: string | undefined) => {
    const at = open.findIndex(
      ([other, file]) =>
        path.basename(other) === path.basename(name) &&
        text !== undefined &&
        file.text !== undefined &&
        count(file.text, TESTS) >= count(text, TESTS),
    )
    return at < 0 ? undefined : open.splice(at, 1)[0]![1]
  }
  return [...before]
    .filter(([name]) => isTest(name))
    .flatMap(([name, file]) => {
      // The same text under another test name was only moved.
      if (!after.has(name) && same.has(file.hash)) return []
      const now = after.get(name) ?? moved(name, file.text)
      if (!now) return [`${name} (removed)`]
      const old = file.text
      const next = now.text
      if (old === undefined || next === undefined || file.hash === now.hash) return []
      const why = [
        ...COUNTED.flatMap(([what, pattern]) => (count(next, pattern) < count(old, pattern) ? [what] : [])),
        ...(count(next, SKIPS) > count(old, SKIPS) ? ["tests skipped"] : []),
      ]
      return why.length ? [`${name} (${why.join(", ")})`] : []
    })
    .toSorted()
}
