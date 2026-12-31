import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const make = async () => {
  const router = (await load("src/router.js")).createRouter()
  for (const [method, pattern] of [
    ["GET", "/files/*path"], ["GET", "/files/:id"], ["GET", "/files/new"], ["DELETE", "/files/:id"],
    ["GET", "/a/:x/c"], ["GET", "/a/b/:y"], ["GET", "/"],
  ])
    router.add(method, pattern, (request) => ({ pattern, ...request }))
  return (method, url) => router.handle({ method, url })
}

await check({
  "the more exact pattern wins": async () => {
    const go = await make()
    assert.equal(go("GET", "/files/new").body.pattern, "/files/new")
    assert.equal(go("GET", "/files/7").body.pattern, "/files/:id")
    assert.equal(go("GET", "/files/7/raw").body.pattern, "/files/*path")
    assert.equal(go("GET", "/a/b/c").body.pattern, "/a/b/:y")
    assert.equal(go("GET", "/").body.pattern, "/")
  },
  "parameters are decoded by segment": async () => {
    const go = await make()
    assert.deepEqual(go("GET", "/files/a%2Fb").body.params, { id: "a/b" })
    assert.deepEqual(go("GET", "/files/x%20y/z/").body.params, { path: "x y/z" })
    assert.equal(go("GET", "/files/%zz").status, 400)
  },
  "query and trailing slash": async () => {
    const go = await make()
    const got = go("GET", "/files/new/?a=1&a=2&b=x+y#top").body
    assert.deepEqual([got.pattern, got.query], ["/files/new", { a: "2", b: "x y" }])
  },
  "not found and wrong method": async () => {
    const go = await make()
    assert.deepEqual(go("GET", "/nothing"), { status: 404 })
    assert.deepEqual(go("GET", "/files").status, 404)
    assert.deepEqual(go("PUT", "/files/7"), { status: 405, allow: ["DELETE", "GET"] })
    assert.equal(go("HEAD", "/files/7").status, 200)
  },
})
