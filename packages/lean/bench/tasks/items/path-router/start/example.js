import assert from "node:assert/strict"
import { createRouter } from "./src/router.js"

const router = createRouter()
router.add("GET", "/notes", () => "all")
assert.equal(router.handle({ method: "POST", url: "/notes" }).status, 405, "a wrong method is not a missing page")
