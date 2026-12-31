import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const lib = () => load("src/config.js")
const layers = () => ({
  defaults: { ui: { theme: "dark", tabs: [1, 2] }, log: { level: "info" }, proxy: "p" },
  user: { ui: { tabs: [3] }, proxy: null },
  project: { log: { level: "debug" } },
})

await check({
  "objects merge, lists replace, null removes": async () =>
    assert.deepEqual((await lib()).resolve(layers()), { ui: { theme: "dark", tabs: [3] }, log: { level: "debug" } }),
  "no layer changes and nothing is shared": async () => {
    const input = layers()
    const out = (await lib()).resolve(input)
    out.ui.tabs.push(9)
    out.log.level = "x"
    assert.deepEqual(input, layers())
  },
  "the last layer that set it is named": async () => {
    const { explain } = await lib()
    assert.deepEqual(explain(layers(), "log.level"), { value: "debug", layer: "project" })
    assert.deepEqual(explain(layers(), "ui.theme"), { value: "dark", layer: "defaults" })
    assert.equal(explain(layers(), "ui").layer, "user")
    assert.equal(explain(layers(), "proxy"), undefined)
    assert.equal(explain(layers(), "ui.none"), undefined)
  },
  "a removed key can be set again": async () => {
    const { resolve } = await lib()
    assert.equal(resolve({ ...layers(), project: { proxy: "q" } }).proxy, "q")
  },
  "the environment": async () => {
    const { parseEnv } = await load("src/env.js")
    const env = parseEnv({ APP_UI__THEME: "light", APP_UI__SIZE: "12", APP_ON: "true", PATH: "/bin", MYAPP_X: "1" })
    assert.deepEqual(env, { ui: { theme: "light", size: 12 }, on: true })
    const { explain } = await lib()
    assert.deepEqual(explain({ ...layers(), env }, "ui.theme"), { value: "light", layer: "env" })
  },
})
