import assert from "node:assert/strict"
import { createTranslator } from "./src/translate.js"

const t = createTranslator({ en: { meet: "{who} meets {who}" } }, "en")
assert.equal(t("meet", { who: "Sam" }), "Sam meets Sam")
