import assert from "node:assert/strict"
import { compare } from "./src/version.js"

assert.equal(compare("3.4.0", "3.12.0"), -1, "3.4.0 is lower than 3.12.0")
