import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const parse = async (text) => (await load("src/csv.js")).parse(text)

await check({
  "quoted commas, breaks and quotes": async () =>
    assert.deepEqual(await parse('a,"b,\r\nc","say ""hi"""\n'), [["a", "b,\r\nc", 'say "hi"']]),
  "both line breaks, none added at the end": async () => assert.deepEqual(await parse("a\r\nb\n"), [["a"], ["b"]]),
  "empty fields and empty lines": async () => assert.deepEqual(await parse("a,\n\n,b"), [["a", ""], [""], ["", "b"]]),
  "a trailing comma at the end": async () => assert.deepEqual(await parse("a,"), [["a", ""]]),
  "empty input and a byte order mark": async () => {
    assert.deepEqual(await parse(""), [])
    assert.deepEqual(await parse("\uFEFFx,y"), [["x", "y"]])
  },
  "broken quoting is refused": async () => {
    for (const text of ['"open', '"a"b,c', '"', 'x,"a""']) await assert.rejects(parse(text), SyntaxError)
  },
})
