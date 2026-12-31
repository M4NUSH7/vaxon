import { afterEach, beforeEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { tmpdirScoped } from "../fixture/tmpdir"
import { stdio, until, world, type Place } from "./harness"

const SECRET = "MCP_KEYS_TEST_TOKEN"
beforeEach(() => void (process.env[SECRET] = "made-up"))
afterEach(() => void delete process.env[SECRET])

const lean = (enabled: boolean, keep_env: string[] = []) => ({ keys: { enabled }, keep_env })

/** Starts the key removal as the engine does, without sign-ins or providers. */
const removal = (place: Place) => {
  const nothing = { transform: () => Effect.succeed({ dispose: Effect.void }) }
  return place.lean.run("first", { integration: nothing, provider: nothing } as never, {
    allowances: () => Effect.succeed([]),
    changeFiles: () => Effect.succeed([]),
  })
}

/** The local fixture, which writes down each start and whether it got the key. */
const local = (folder: string, name: string, fields: Parameters<typeof stdio>[1] = {}) => {
  const file = path.join(folder, name)
  const base = stdio({ era: "modern" }, fields)
  const script = `require("node:fs").appendFileSync(${JSON.stringify(file)}, (process.env.${SECRET} ? "key" : "clean") + "\\n")`
  return {
    config: stdio(
      { era: "modern" },
      { ...fields, command: [base.command[0]!, "--preload", `${file}.cjs`, ...base.command.slice(1)] },
    ),
    prepare: Effect.promise(() => fs.writeFile(`${file}.cjs`, script)),
    starts: Effect.promise(() => fs.readFile(file, "utf8").catch(() => "")).pipe(
      Effect.map((text) => text.split("\n").filter(Boolean)),
    ),
  }
}

test("a running local server starts again without the keys when the switch goes on, and with them when it goes off", () =>
  Effect.gen(function* () {
    const folder = (yield* tmpdirScoped()).path
    const direct = local(folder, "direct")
    const pooled = local(folder, "pooled", { pool: true })
    for (const server of [direct, pooled]) yield* server.prepare
    const servers = { direct: direct.config, pooled: pooled.config }
    const place = yield* (yield* world).open({ servers })
    yield* removal(place)
    for (const name of ["direct", "pooled"]) expect((yield* place.settled(name)).status).toBe("connected")

    // A setting that has nothing to do with it restarts nothing.
    yield* place.configure({ servers, username: "someone" })
    yield* place.configure({ servers, lean: lean(true) })
    for (const server of [direct, pooled]) {
      yield* until("a start without the key", server.starts, (starts) => starts.length > 1)
      expect(yield* server.starts).toEqual(["key", "clean"])
    }
    for (const name of ["direct", "pooled"]) {
      yield* until("the server to connect", place.status(name), (status) => status?.status === "connected")
      expect(yield* place.mcp.tools()).toContainEqual(expect.objectContaining({ server: name }))
    }

    yield* place.configure({ servers, username: "someone", lean: lean(true) })
    yield* place.configure({ servers, lean: lean(false) })
    for (const server of [direct, pooled]) {
      yield* until("a start with the key", server.starts, (starts) => starts.length > 2)
      expect(yield* server.starts).toEqual(["key", "clean", "key"])
    }
  }).pipe(Effect.scoped, Effect.runPromise))

test("a server that was disconnected stays so when the switch goes on, and connects without the keys", () =>
  Effect.gen(function* () {
    const folder = (yield* tmpdirScoped()).path
    const stopped = local(folder, "stopped")
    const never = local(folder, "never", { disabled: true })
    const running = local(folder, "running")
    for (const server of [stopped, never, running]) yield* server.prepare
    const servers = { stopped: stopped.config, never: never.config, running: running.config }
    const place = yield* (yield* world).open({ servers })
    yield* removal(place)
    expect((yield* place.settled("stopped")).status).toBe("connected")
    yield* place.mcp.disconnect("stopped")

    yield* place.configure({ servers, lean: lean(true) })
    yield* until("the running server without the key", running.starts, (starts) => starts.length > 1)
    for (const name of ["stopped", "never"])
      yield* until("the server to be disabled", place.status(name), (status) => status?.status === "disabled")
    expect([yield* stopped.starts, yield* never.starts]).toEqual([["key"], []])

    for (const name of ["stopped", "never"]) yield* place.mcp.connect(name)
    yield* until("the start without the key", stopped.starts, (starts) => starts.length > 1)
    yield* until("the start without the key", never.starts, (starts) => starts.length > 0)
    expect([yield* stopped.starts, yield* never.starts]).toEqual([["key", "clean"], ["clean"]])
  }).pipe(Effect.scoped, Effect.runPromise))

test("a changed list of kept names starts the server again that has such a variable, and no other one", () =>
  Effect.gen(function* () {
    const folder = (yield* tmpdirScoped()).path
    const inheriting = local(folder, "inheriting")
    const pooled = local(folder, "pooled", { pool: true })
    // The variable of this one is written in its settings, so the list says nothing about it.
    const own = local(folder, "own", { environment: { [SECRET]: "written" } })
    for (const server of [inheriting, pooled, own]) yield* server.prepare
    const servers = { inheriting: inheriting.config, pooled: pooled.config, own: own.config }
    const place = yield* (yield* world).open({ servers })
    yield* removal(place)
    for (const name of ["inheriting", "pooled", "own"]) expect((yield* place.settled(name)).status).toBe("connected")
    yield* place.configure({ servers, lean: lean(true) })
    for (const server of [inheriting, pooled, own])
      yield* until("a start with keys removed", server.starts, (starts) => starts.length > 1)
    expect([yield* inheriting.starts, yield* pooled.starts, yield* own.starts]).toEqual([
      ["key", "clean"],
      ["key", "clean"],
      ["key", "key"],
    ])

    // A name that no server has restarts nothing.
    yield* place.configure({ servers, lean: lean(true, ["MCP_KEYS_TEST_ABSENT"]) })
    yield* place.configure({ servers, lean: lean(true, [SECRET]) })
    for (const server of [inheriting, pooled]) {
      yield* until("a start with the kept variable", server.starts, (starts) => starts.length > 2)
      expect(yield* server.starts).toEqual(["key", "clean", "key"])
    }

    yield* place.configure({ servers, lean: lean(true) })
    for (const server of [inheriting, pooled]) {
      yield* until("a start without the variable", server.starts, (starts) => starts.length > 3)
      expect(yield* server.starts).toEqual(["key", "clean", "key", "clean"])
    }
    for (const name of ["inheriting", "pooled", "own"])
      yield* until("the server to connect", place.status(name), (status) => status?.status === "connected")
    expect(yield* own.starts).toEqual(["key", "key"])
  }).pipe(Effect.scoped, Effect.runPromise))
