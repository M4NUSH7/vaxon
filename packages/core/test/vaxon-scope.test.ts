import path from "path"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@vaxon/core/effect/app-node-builder"
import { Global } from "@vaxon/util/global"
import { Npm } from "@vaxon/util/npm"
import { discoverPluginRuntimeSpecifiers, pluginRuntimeLoaderCode } from "../../plugin/src/runtime-modules"
import { tmpdir } from "./fixture/tmpdir"

// Vaxon does not own the npm scope @vaxon, so a package there would be a stranger's.
describe("npm scope @vaxon", () => {
  async function install(spec: string) {
    await using tmp = await tmpdir()
    const requests: string[] = []
    await using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const name = decodeURIComponent(new URL(request.url).pathname).slice(1)
        requests.push(name)
        if (name !== "acme-plugin") return new Response("missing", { status: 404 })
        const manifest = {
          name,
          version: "1.0.0",
          dependencies: { "@vaxon/plugin": "*", "@opencode/plugin": "*" },
          dist: { tarball: `${new URL(request.url).origin}/acme-plugin.tgz` },
        }
        return Response.json({ name, "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": manifest } })
      },
    })
    const cache = path.join(tmp.path, "cache")
    // The user's own setting for the scope does not bring the request back.
    await Bun.write(
      path.join(cache, "npm", await Npm.cacheKey(spec), ".npmrc"),
      `registry=${server.url}\n@vaxon:registry=${server.url}\ncache=${path.join(tmp.path, "npm-cache")}\nfetch-retries=0\n`,
    )
    const layer = AppNodeBuilder.build(Npm.node, [Global.node.replace(Global.layerWith({ cache, state: tmp.path }))])
    const error = await Npm.Service.use((npm) => npm.add(spec)).pipe(
      Effect.flip,
      Effect.scoped,
      Effect.provide(layer),
      Effect.runPromise,
    )
    return { requests, error }
  }

  test("a direct install asks no registry", async () => {
    const result = await install("@vaxon/plugin")
    expect(result.requests).toEqual([])
    expect(result.error.message).toContain("@vaxon/plugin")
  })

  test("a plugin's own dependency on it asks no registry, other names are asked for as written", async () => {
    const result = await install("acme-plugin")
    expect(result.requests).toContain("acme-plugin")
    expect(result.requests).toContain("@opencode/plugin")
    expect(result.requests.filter((name) => name.startsWith("@vaxon"))).toEqual([])
  })
})

test("plugins get the bundled plugin package under its own and the stock name", () => {
  const entries = discoverPluginRuntimeSpecifiers()
  const own = [...entries].filter(([name]) => name === "@vaxon/plugin" || name.startsWith("@vaxon/plugin/"))
  expect(own.length).toBeGreaterThan(1)
  for (const [name, file] of own) {
    const stock = name.replace("@vaxon/", "@opencode/")
    expect(entries.get(stock)).toBe(file)
    expect(pluginRuntimeLoaderCode(stock, entries)).toBe(pluginRuntimeLoaderCode(name, entries))
  }
})
