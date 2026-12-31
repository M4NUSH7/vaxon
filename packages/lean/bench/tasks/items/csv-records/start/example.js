import assert from "node:assert/strict"
import { parse } from "./src/csv.js"

assert.deepEqual(parse('name,"Doe, Jo"'), [["name", "Doe, Jo"]])
