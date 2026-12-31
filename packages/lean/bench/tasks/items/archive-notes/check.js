import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const make = async () => {
  const store = (await load("src/store.js")).createStore()
  store.add("Milk")
  store.add("milk the cow")
  return store
}
const ids = (notes) => notes.map((note) => note.id)

await check({
  "archived notes leave the list and come back": async () => {
    const store = await make()
    store.archive(1, 10)
    store.archive(1, 20)
    assert.deepEqual([ids(store.list()), ids(store.list({ archived: true }))], [[2], [1]])
    assert.equal(store.list({ archived: true })[0].archivedAt, 10)
    store.restore(1)
    assert.deepEqual(ids(store.list()), [1, 2])
    assert.throws(() => store.archive(9, 1))
    assert.throws(() => store.restore(9))
  },
  "search": async () => {
    const store = await make()
    const { search } = await load("src/search.js")
    store.archive(1, 0)
    assert.deepEqual(ids(search(store, "MILK")), [2])
    assert.deepEqual(ids(search(store, "milk", { archived: true })), [1, 2])
  },
  "saved files old and new": async () => {
    const { save, restore } = await load("src/serialize.js")
    const old = restore(JSON.stringify({ version: 1, notes: [{ id: 4, text: "x" }] }))
    assert.deepEqual(old.list(), [{ id: 4, text: "x", archivedAt: null }])
    const store = await make()
    store.archive(1, 0)
    const text = save(store)
    assert.equal(JSON.parse(text).version, 2)
    assert.deepEqual(ids(restore(text).list({ archived: true })), [1])
    assert.equal(restore(text).add("new"), 3)
    assert.throws(() => restore(JSON.stringify({ version: 3, notes: [] })))
  },
  "the command line": async () => {
    const store = await make()
    const { run } = await load("src/cli.js")
    run(store, ["archive", "1"], 0)
    assert.equal(run(store, ["list"], 0), "2 milk the cow")
    assert.equal(run(store, ["list", "--archived"], 0), "1 Milk")
    run(store, ["restore", "1"], 0)
    assert.equal(run(store, ["list", "--archived"], 0), "")
  },
})
