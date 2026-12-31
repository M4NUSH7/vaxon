import assert from "node:assert/strict"
import { walk } from "./src/walk.js"

const files = { ".ignore": "*.bak\n!keep.bak", "keep.bak": "", "old.bak": "" }
assert.deepEqual(walk(files), [".ignore", "keep.bak"], "! takes a path back in")
