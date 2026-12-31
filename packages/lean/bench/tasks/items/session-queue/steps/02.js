import assert from "node:assert/strict"
import { createQueue } from "./src/queue.js"

const queue = createQueue({ now: () => 0 })
const id = queue.add("mail")
assert.deepEqual(queue.take(), { id, payload: "mail", attempt: 1 })

const draft = queue.add("draft")
const urgent = queue.add("report", { priority: 2 })
const note = queue.add("note")
assert.deepEqual([queue.take().id, queue.take().id, queue.take().id], [urgent, draft, note])
