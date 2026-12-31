import assert from "node:assert/strict"
import { createQueue } from "./src/queue.js"

const queue = createQueue({ now: () => 0 })
const id = queue.add("mail")
assert.deepEqual(queue.take(), { id, payload: "mail", attempt: 1 })
