import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const catalogs = {
  en: {
    files: { zero: "no files", one: "{count} file", other: "{count} files" },
    hi: "Hi {name}, {name}! {{x}} {gone}",
    bye: "Bye",
    empty: "",
  },
  pl: { files: { one: "{count} plik", few: "{count} pliki", many: "{count} plików", other: "{count} pliku" } },
  "pl-PL": { bye: "Pa" },
  de: { hi: "Hallo {name}" },
}
const make = async (locale) => (await load("src/translate.js")).createTranslator(catalogs, locale)

await check({
  "the chain of catalogs and a missing key": async () => {
    const t = await make("pl-PL")
    assert.equal(t("bye"), "Pa")
    assert.equal(t("files", { count: 3 }), "3 pliki")
    assert.equal(t("empty"), "")
    assert.equal(t("nope"), "nope")
    assert.equal(t("toString"), "toString")
  },
  "plural forms": async () => {
    const pl = await make("pl")
    assert.deepEqual([1, 2, 5, 22].map((count) => pl("files", { count })), [
      "1 plik", "2 pliki", "5 plików", "22 pliki",
    ])
    const en = await make("en")
    assert.deepEqual([0, 1, 2].map((count) => en("files", { count })), ["no files", "1 file", "2 files"])
  },
  "numbers follow the catalog that supplied the message": async () => {
    assert.equal((await make("de-AT"))("files", { count: 1234.5 }), "1,234.5 files")
    assert.equal((await make("de"))("hi", { name: 1234.5 }), "Hallo 1.234,5")
  },
  "placeholders": async () => {
    const t = await make("en")
    assert.equal(t("hi", { name: "{gone} $&" }), "Hi {gone} $&, {gone} $&! {x} {gone}")
  },
  "missing keys": async () => {
    const { missing } = await load("src/report.js")
    assert.deepEqual(missing(catalogs, "pl-PL"), ["empty", "hi"])
    assert.deepEqual(missing(catalogs, "de"), ["bye", "empty", "files"])
  },
})
