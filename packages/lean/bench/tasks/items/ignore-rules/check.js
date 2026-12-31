import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const walk = async (rules, ...paths) => {
  const files = Object.fromEntries(paths.map((path) => [path, ""]))
  for (const [path, text] of Object.entries(rules)) files[path] = text
  return (await load("src/walk.js")).walk(files).filter((path) => !path.endsWith(".ignore"))
}

await check({
  "names at any depth, stars within a name": async () =>
    assert.deepEqual(await walk({ ".ignore": "*.log\n# c\n\na?c" }, "x.log", "d/y.log", "d/abc", "x.log.txt", "ac"), [
      "ac", "x.log.txt",
    ]),
  "anchored rules and double stars": async () =>
    assert.deepEqual(
      await walk({ ".ignore": "/top\nsrc/*.js\ndocs/**/draft" }, "top", "a/top", "src/a.js", "src/b/c.js", "docs/draft", "docs/x/y/draft"),
      ["a/top", "src/b/c.js"],
    ),
  "folders only": async () =>
    assert.deepEqual(await walk({ ".ignore": "out/" }, "out/a", "b/out/c", "c/out"), ["c/out"]),
  "negation, order and ignored folders": async () =>
    assert.deepEqual(
      await walk(
        { ".ignore": "*.tmp\n!keep.tmp\nbuild/\n!build/keep", "build/.ignore": "!keep", "d/.ignore": "!*.tmp\nkeep.tmp" },
        "a.tmp", "keep.tmp", "build/keep", "d/a.tmp", "d/keep.tmp", "e/a.tmp",
      ),
      ["d/a.tmp", "keep.tmp"],
    ),
  "other characters are literal, rules stay in their folder": async () => {
    const got = await walk({ ".ignore": "a.b\n(x)+", "s/.ignore": "/n" }, "a.b", "axb", "(x)+", "s/n", "n", "s/t/n")
    assert.deepEqual(got, ["axb", "n", "s/t/n"])
  },
})
