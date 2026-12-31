import assert from "node:assert/strict"
import { evaluate } from "./src/formula.js"

assert.equal(evaluate("2 * 3 ^ 2", {}), 18, "^ binds tightest")
