import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { TestBlock } from "../src/testing/block"
import { FakeProvider } from "../src/testing/provider"
import { TestTool } from "../src/testing/tool"

// Only reserved names and addresses, so that nothing real is asked even when the block fails.
const NAME = "blocked.invalid"
const ADDRESS = "192.0.2.1"
const message = (host: string) => `Blocked by the test tool: ${host} is not on this PC`
const PROXIES = {
  HTTP_PROXY: undefined,
  HTTPS_PROXY: undefined,
  http_proxy: undefined,
  https_proxy: undefined,
  no_proxy: undefined,
}

const open: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of open.splice(0).toReversed()) await stop()
})

async function block() {
  const folder = await mkdtemp(path.join(os.tmpdir(), "vaxon-block-"))
  open.push(() => rm(folder, { recursive: true, force: true }))
  const started = await TestBlock.start(folder)
  open.push(started.stop)
  const run = async (command: string[], env: Record<string, string | undefined> = {}) => {
    const child = Bun.spawn(command, {
      cwd: folder,
      env: { ...process.env, ...started.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { out, err, code: await child.exited }
  }
  const script = async (command: string[], file: string, args: string[], env?: Record<string, string | undefined>) => {
    const { out, err } = await run([...command, path.join(import.meta.dir, "fixture", file), ...args], env)
    if (!out.startsWith("{")) throw new Error(out + err)
    return JSON.parse(out) as Record<string, unknown>
  }
  return { ...started, run, script }
}

/** Those that did not fail with the error of the block. Clients without an address of their own are named instead. */
const passed = (results: Record<string, unknown>, host: string) =>
  Object.entries(results).filter(([name, text]) => text !== message(host) && text !== message(name))

for (const host of [NAME, ADDRESS])
  test(`every client of Bun is refused without a proxy: ${host}`, async () => {
    const { args, hosts, script } = await block()
    const command = [process.execPath, "--no-install", ...args]
    const results = await script(command, "clients.mjs", [host], { ...PROXIES, BUN_OPTIONS: undefined })
    expect(Object.keys(results).length).toBeGreaterThan(30)
    expect(passed(results, host)).toEqual([])
    expect(hosts()).toContain(host)
  })

for (const runtime of [process.execPath, Bun.which("node")])
  test.skipIf(!runtime)(
    `children get the block from the environment: ${path.basename(runtime ?? "node")}`,
    async () => {
      const { hosts, script } = await block()
      const results = await script([runtime!], "clients.mjs", [NAME], PROXIES)
      expect(Object.keys(results).length).toBeGreaterThan(15)
      expect(passed(results, NAME)).toEqual([])
      expect(hosts()).toContain(NAME)
    },
  )

test("a child gets the address of the block in the small-letter proxy names", async () => {
  const before = process.env.https_proxy
  process.env.https_proxy = "http://192.0.2.1:9"
  try {
    const { env, run } = await block()
    const { out, err } = await run([
      process.execPath,
      "-e",
      `console.log(JSON.stringify({ http_proxy: process.env.http_proxy, https_proxy: process.env.https_proxy, no_proxy: process.env.no_proxy }))`,
    ])
    if (!out.startsWith("{")) throw new Error(out + err)
    const printed = JSON.parse(out) as Record<string, unknown>
    expect(printed.http_proxy).toBe(env.HTTP_PROXY)
    expect(printed.https_proxy).toBe(env.HTTP_PROXY)
    expect(printed.no_proxy).toBe(env.NO_PROXY)
  } finally {
    if (before === undefined) delete process.env.https_proxy
    else process.env.https_proxy = before
  }
})

test("what the block cannot replace meets a proxy that names the host and sends nothing on", async () => {
  const { args, hosts, run, script } = await block()
  const results = await script([process.execPath, "--no-install", ...args], "clients.mjs", [NAME, "open"])
  expect(Object.values(results).join()).not.toMatch(/no error|no answer|ENOTFOUND/)
  expect(hosts()).toEqual([NAME])
  const git = await run(["git", "ls-remote", "https://git.invalid/x"], { GIT_TERMINAL_PROMPT: "0" })
  expect(git.code).not.toBe(0)
  expect(hosts()).toContain("git.invalid")
})

test("requests on this PC work as without the block, but a redirect does not lead out", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { pathname } = new URL(request.url)
      if (pathname === "/end") return new Response(`${request.method} ${await request.text()}`)
      if (pathname === "/outside") return Response.redirect(`http://${NAME}/`)
      return new Response(null, { status: Number(pathname.slice(1)), headers: { location: "/end" } })
    },
  })
  open.push(() => server.stop(true))
  const { args, script } = await block()
  const base = `http://127.0.0.1:${server.port}`
  const { outside, ...same } = await script([process.execPath, ...args], "loopback.mjs", [base])
  const without = await script([process.execPath], "loopback.mjs", [base], { BUN_OPTIONS: undefined })
  expect(same).toEqual({ ...without, outside: undefined })
  expect(outside).toBe(message(NAME))
})

test("a decision question to the built-in provider is refused, and a host that was not named fails the test", async () => {
  const ask = async (blocked?: string[]) => {
    const provider = FakeProvider.start()
    open.push(provider.stop)
    const tool = await TestTool.start({
      blocked,
      settings: {
        model: "test/test-model",
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
        providers: { test: provider.settings(), opencode: { settings: { baseURL: `https://${NAME}/v1` } } },
      },
    })
    const tried = await (async () => {
      const session = await tool.createSession({ title: "Decision" })
      await tool.prompt(session, "hello")
      const at = `location%5Bdirectory%5D=${encodeURIComponent(tool.project)}`
      const models = (await tool.api("GET", `/api/model?types=decision&${at}`)).data as any[]
      const free = models.find((model) => model.providerID === "opencode")
      // Nothing is asked unless the address was replaced.
      expect(free.settings.baseURL).toBe(`https://${NAME}/v1`)
      const questions = [{ type: "predicate", name: "safe", instructions: "Is it safe?" }]
      const input = { model: `opencode/${free.id}`, input: "made-up text", questions }
      const code = `return await tools.classify(${JSON.stringify(input)})`
      provider.script([{ tools: [{ name: "execute", input: { code } }] }, { text: "done" }])
      await tool.prompt(session, "decide")
      expect(JSON.stringify(provider.requests.at(-1)!.body.messages)).toContain(message(NAME))
      return tool.blocked()
    })().catch(async (error) => {
      await tool.stop().catch(() => {})
      throw error
    })
    expect(tried).toEqual([NAME])
    return tool.stop()
  }
  await ask([NAME])
  await expect(ask()).rejects.toThrow(`The tool tried to reach ${NAME}`)
})
