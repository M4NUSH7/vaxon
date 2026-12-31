import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const lib = () => load("src/version.js")
const ascending = [
  "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11",
  "1.0.0-rc-1", "1.0.0", "1.2.0", "1.10.0", "2.0.0",
]

await check({
  "the whole order": async () => {
    const { compare } = await lib()
    for (let i = 1; i < ascending.length; i++) {
      assert.equal(compare(ascending[i - 1], ascending[i]), -1, `${ascending[i - 1]} < ${ascending[i]}`)
      assert.equal(compare(ascending[i], ascending[i - 1]), 1)
    }
  },
  "build data is ignored": async () => assert.equal((await lib()).compare("1.0.0+a-b", "1.0.0+c"), 0),
  "latest skips pre-releases unless asked": async () => {
    const { latest } = await lib()
    const list = ["1.10.0", "2.0.0-rc.1", "1.9.0"]
    assert.equal(latest(list), "1.10.0")
    assert.equal(latest(list, { prerelease: true }), "2.0.0-rc.1")
    assert.equal(latest(["1.0.0-a"]), undefined)
    assert.deepEqual(list, ["1.10.0", "2.0.0-rc.1", "1.9.0"])
  },
})
