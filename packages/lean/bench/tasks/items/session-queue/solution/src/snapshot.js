import { createQueue } from "./queue.js"

export const save = (queue) => JSON.stringify(queue.state())

export const restore = (text, options) => createQueue(options, JSON.parse(text))
