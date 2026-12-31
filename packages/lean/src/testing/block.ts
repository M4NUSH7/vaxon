export * as TestBlock from "./block.js"

import { existsSync, readFileSync } from "node:fs"
import net from "node:net"
import path from "node:path"
import { pathToFileURL } from "node:url"

export interface Block {
  /** Arguments of Bun for the process itself. They hold even if a test replaces the environment. */
  readonly args: ReadonlyArray<string>
  /** Environment of the process, which its children inherit. */
  readonly env: Readonly<Record<string, string>>
  /** Hosts outside this PC that were tried so far, once each. */
  readonly hosts: () => ReadonlyArray<string>
  /** Ends the block after its process and returns the hosts. */
  readonly stop: () => ReadonlyArray<string>
}

/**
 * Keeps a process that a test starts on this PC. Free models of the built-in provider work without a key, so a test
 * could otherwise reach a real service. `block.mjs` refuses in the process and in its Bun and Node children; other
 * programs, such as git and curl, and the few clients of Bun that cannot be replaced meet a proxy that only listens.
 */
export async function start(folder: string): Promise<Block> {
  const file = path.join(folder, "blocked-hosts.txt")
  const preload = path.join(import.meta.dir, "block.mjs")
  const asked = new Set<string>()
  const proxy = net.createServer((socket) => {
    socket.on("error", () => {})
    socket.once("data", (data) => {
      const target = data.toString("latin1").split(" ")[1] ?? ""
      asked.add(URL.parse(target.includes("://") ? target : `http://${target}`)?.hostname || "unknown")
      socket.destroy()
    })
  })
  await new Promise<void>((resolve, reject) => proxy.once("error", reject).listen(0, "127.0.0.1", resolve))
  proxy.unref()
  const address = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`
  const hosts = () => [
    ...new Set([...asked, ...(existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [])]),
  ]
  return {
    args: [`--preload=${preload}`],
    env: {
      TEST_BLOCKED_HOSTS: file,
      // Quoted as a whole, the only form in which Bun takes a path with a space.
      BUN_OPTIONS: `"--preload=${preload.replaceAll("\\", "/")}"`,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      HTTP_PROXY: address,
      HTTPS_PROXY: address,
      // curl and git read these in small letters only.
      http_proxy: address,
      https_proxy: address,
      NO_PROXY: "127.0.0.1,localhost,::1",
      no_proxy: "127.0.0.1,localhost,::1",
    },
    hosts,
    stop: () => {
      proxy.close()
      return hosts()
    },
  }
}

/** Fails for each host that the test did not name. */
export function refuseOthers(tried: ReadonlyArray<string>, expected: ReadonlyArray<string> = []) {
  const others = tried.filter((host) => !expected.includes(host))
  if (others.length)
    throw new Error(`The tool tried to reach ${others.join(", ")}. Name a host that is expected in "blocked".`)
}
