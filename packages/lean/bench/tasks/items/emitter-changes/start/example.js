import assert from "node:assert/strict"
import { createEmitter } from "./src/emitter.js"

const emitter = createEmitter()
const seen = []
emitter.once("tick", () => seen.push("a"))
emitter.on("tick", () => seen.push("b"))
emitter.emit("tick")
assert.deepEqual(seen, ["a", "b"], "every listener registered at the start is called")
