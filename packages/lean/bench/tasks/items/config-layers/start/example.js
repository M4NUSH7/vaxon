import assert from "node:assert/strict"
import { resolve } from "./src/config.js"

const merged = resolve({ defaults: { net: { port: 80, hosts: ["a", "b"] } }, user: { net: { hosts: ["c"] } } })
assert.deepEqual(merged, { net: { port: 80, hosts: ["c"] } }, "objects merge and lists replace")
