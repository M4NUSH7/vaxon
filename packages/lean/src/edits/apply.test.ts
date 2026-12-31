import { describe, expect, test } from "bun:test"
import { apply, refusal } from "./apply"
import { breaks, broken, excerpt } from "./syntax"

describe("changes to one text", () => {
  test("are made in order, each on the result of the one before", () => {
    expect(
      apply("one\ntwo\n", [
        { oldString: "one", newString: "first" },
        { oldString: "first\ntwo", newString: "first\nsecond" },
      ]),
    ).toEqual({ ok: true, text: "first\nsecond\n", replacements: 2 })
  })

  test("keep CRLF line endings, also across two changes", () => {
    expect(
      apply("a\r\nb\r\nc\r\n", [
        { oldString: "a\nb", newString: "a\nB\nnew" },
        { oldString: "c", newString: "C" },
      ]),
    ).toMatchObject({ ok: true, text: "a\r\nB\r\nnew\r\nC\r\n" })
  })

  test("name the change that does not fit and show the nearest lines", () => {
    const result = apply("function one() {\n  return 1\n}\n", [
      { oldString: "one", newString: "first" },
      { oldString: "function first() {\n  return 2\n}", newString: "x" },
    ])
    expect(result).toMatchObject({ ok: false, index: 1 })
    expect(!result.ok && result.hint).toContain("1: function first() {")
  })

  test("need one match unless all are wanted", () => {
    expect(apply("a a", [{ oldString: "a", newString: "b" }])).toMatchObject({
      ok: false,
      reason: expect.stringContaining("Found 2 matches"),
    })
    expect(apply("a a", [{ oldString: "a", newString: "b", replaceAll: true }])).toEqual({
      ok: true,
      text: "b b",
      replacements: 2,
    })
  })

  test("are refused when empty or without a change", () => {
    expect(refusal({ oldString: "", newString: "a" })).toContain("must not be empty")
    expect(refusal({ oldString: "a", newString: "a" })).toContain("identical")
    expect(refusal({ oldString: "a", newString: "b" })).toBeUndefined()
  })
})

describe("syntax", () => {
  test.each([
    ["a.json", '{"a":1}', '{"a":1'],
    ["a.jsonc", '{"a":1, // note\n}', '{"a":1,,}'],
    ["a.ts", "const a: number = 1", "const a: number = "],
    ["a.tsx", "const a = <b></b>", "const a = <b></c>"],
    ["a.js", "function f() {}", "function f() {"],
    ["a.toml", "a = 1", "a = "],
    ["a.yaml", "a: 1", "a: [1"],
  ])("of %s: a change that breaks it is found", (file, good, bad) => {
    expect(broken(file, good)).toBeUndefined()
    expect(breaks(file, good, bad)).toBeDefined()
  })

  test("is not checked for a file that was broken before, or of a kind without a parser", () => {
    expect(breaks("a.ts", "const =", "const = =")).toBeUndefined()
    expect(breaks("a.py", "x = 1", "x = (")).toBeUndefined()
  })

  test("accepts a first line that names the interpreter, and still finds what breaks below it", () => {
    const first = "#!/usr/bin/env node\n"
    expect(breaks("a.js", "foo()\n", `${first}foo()\n`)).toBeUndefined()
    expect(breaks("a.js", `${first}foo()\n`, `${first}\nfoo((\n`)?.line).toBe(3)
    expect(breaks("a.js", "foo()\n", `foo()\n${first}`)).toBeDefined()
  })

  test("does not judge a class with an accessor field, which the parser does not know", () => {
    const before = "class A {\n  x = 1\n}\n"
    for (const field of ["accessor x", "static accessor #x", "@tracked accessor x", 'accessor ["x"]'])
      expect(breaks("a.ts", before, `class A {\n  ${field} = 1\n}\n`)).toBeUndefined()
    expect(breaks("a.ts", before, "const accessor = {\n")).toBeDefined()
  })

  test("names the line of the problem", () => {
    expect(broken("a.ts", "const a = 1\nconst b = )\n")?.line).toBe(2)
    expect(broken("a.json", '{\n"a": 1\n"b": 2\n}')?.line).toBe(3)
  })

  test("is read without running a macro of the file", () => {
    const text = 'import { run } from "./missing-macro" with { type: "macro" }\nexport const a = run()\n'
    expect(broken("a.ts", text)).toBeUndefined()
  })

  test("is shown with line numbers around the problem", () => {
    expect(excerpt("a\r\nb\nc\nd\ne\nf\ng\nh\ni", 5)).toBe("2: b\n3: c\n4: d\n5: e\n6: f\n7: g\n8: h")
  })
})
