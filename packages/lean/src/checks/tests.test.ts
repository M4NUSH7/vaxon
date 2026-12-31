import { describe, expect, test } from "bun:test"
import type { ChecksFiles } from "./files"
import { ChecksTests } from "./tests"

const files = (entries: Record<string, string>): ChecksFiles.Snapshot =>
  new Map(
    Object.entries(entries).map(([name, text]) => [name, { size: text.length, mtime: 0, hash: text, text }] as const),
  )
const full = 'test("a", () => {\n  expect(1).toBe(1)\n  expect(2).toBe(2)\n})\ntest("b", () => expect(3).toBe(3))\n'

describe("weakened tests", () => {
  for (const [name, next, why] of [
    ["a test is deleted", 'test("a", () => {\n  expect(1).toBe(1)\n  expect(2).toBe(2)\n})\n', "fewer tests, fewer assertions"],
    ["an assertion is commented out", full.replace("  expect(2)", "  // expect(2)"), "fewer assertions"],
    ["a test is skipped", full.replace('test("b"', 'test.skip("b"'), "fewer tests, tests skipped"],
    ["only one test is left running", full.replace('test("b"', 'test.only("b"'), "fewer tests, tests skipped"],
  ] as const)
    test(name, () => {
      expect(ChecksTests.weakened(files({ "a.test.ts": full }), files({ "a.test.ts": next }))).toEqual([
        `a.test.ts (${why})`,
      ])
    })

  test("a removed file is named, a moved one and an added or grown one are not", () => {
    const before = files({ "test/a.py": "def test_a():\n    assert x\n", "src/a.ts": "expect(1)" })
    expect(ChecksTests.weakened(before, files({}))).toEqual(["test/a.py (removed)"])
    expect(ChecksTests.weakened(before, files({ "tests/a.py": "def test_a():\n    assert x\n" }))).toEqual([])
    expect(
      ChecksTests.weakened(
        before,
        files({ "test/a.py": "def test_a():\n    assert x\n    assert y\n", "new.test.ts": full }),
      ),
    ).toEqual([])
  })

  test("a glob in a string starts no comment", () => {
    const glob = 'const files = "src/*.ts"\n'
    const end = 'const all = "lib/*/a"\n'
    const before = glob + full + end
    expect(ChecksTests.weakened(files({ "a.test.ts": full + end }), files({ "a.test.ts": before }))).toEqual([])
    expect(ChecksTests.weakened(files({ "a.test.ts": before }), files({ "a.test.ts": glob + end }))).toEqual([
      "a.test.ts (fewer tests, fewer assertions)",
    ])
  })

  test("tests in a block comment do not count", () => {
    const next = `  /*\n${full}*/\n`
    expect(ChecksTests.weakened(files({ "a.test.ts": full }), files({ "a.test.ts": next }))).toEqual([
      "a.test.ts (fewer tests, fewer assertions)",
    ])
  })

  test("a file that moved with another import is not removed, and each new file stands for one", () => {
    const old = `import { a } from "./a"\n${full}`
    const next = old.replace("./a", "../a")
    expect(ChecksTests.weakened(files({ "a.test.ts": old }), files({ "test/a.test.ts": next }))).toEqual([])
    expect(ChecksTests.weakened(files({ "a.test.ts": old }), files({ "test/b.test.ts": next }))).toEqual([
      "a.test.ts (removed)",
    ])
    expect(ChecksTests.weakened(files({ "a.test.ts": old }), files({ "test/a.test.ts": "" }))).toEqual([
      "a.test.ts (removed)",
    ])
    expect(
      ChecksTests.weakened(files({ "a.test.ts": old, "b/a.test.ts": old + "\n" }), files({ "test/a.test.ts": next })),
    ).toEqual(["b/a.test.ts (removed)"])
    expect(
      ChecksTests.weakened(files({ "a.test.ts": old, "b/a.test.ts": old + "\n" }), files({ "test/a.test.ts": old })),
    ).toEqual(["b/a.test.ts (removed)"])
  })

  test("a moved file that checks less is named with what it lost", () => {
    const next = full.replace("  expect(2).toBe(2)\n", "")
    expect(ChecksTests.weakened(files({ "a.test.ts": full }), files({ "test/a.test.ts": next }))).toEqual([
      "a.test.ts (fewer assertions)",
    ])
  })
})
