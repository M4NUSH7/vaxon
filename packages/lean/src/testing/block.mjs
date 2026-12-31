// Preloaded into the tool that a test starts, and into its Bun and Node children: only this PC can be reached.
// Plain JavaScript, because a Node child of any version must be able to load it.
import { fileURLToPath } from "node:url"

const report = process.env.TEST_BLOCKED_HOSTS
const { appendFileSync } = process.getBuiltinModule("node:fs")
const net = process.getBuiltinModule("node:net")
const loaded = Symbol.for("vaxon.test.block")

/** @param {string} host */
function local(host) {
  const name = host.replace(/^\[|\]$/g, "").toLowerCase()
  return (
    name === "localhost" || name === "::1" || /^(::ffff:)?127\.\d+\.\d+\.\d+$/.test(name) || /^::ffff:7f/.test(name)
  )
}

/** Writes the host down for the test and returns the error, so that each client can fail in its own way. */
function refuse(host) {
  if (report) appendFileSync(report, `${host}\n`)
  return Object.assign(new Error(`Blocked by the test tool: ${host} is not on this PC`), { code: "ERR_TEST_BLOCKED" })
}

function check(host) {
  if (!local(host)) throw refuse(host)
}

function checkUrl(value) {
  const url = new URL(value)
  if (["data:", "blob:", "file:"].includes(url.protocol)) return
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) throw refuse(url.hostname || url.href)
  check(url.hostname)
}

/** Every TCP and TLS client of Node's modules ends here, HTTP/2 included, whatever package calls it. */
function blockSockets() {
  const connect = net.Socket.prototype.connect
  net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0]
    const options = typeof first === "object" && first !== null ? first : undefined
    // A path is a local socket or a pipe.
    const path = options ? options.path : typeof first === "string" && Number.isNaN(Number(first)) ? first : undefined
    const host = String((options ? options.host : typeof args[1] === "string" ? args[1] : undefined) ?? "localhost")
    if (path || local(host)) return connect.apply(this, args)
    const error = refuse(host)
    process.nextTick(() => this.destroy(error))
    return this
  }
}

/** Datagrams and lookups; a lookup of a name on this PC goes on. */
function blockDatagrams() {
  const { Socket } = process.getBuiltinModule("node:dgram")
  for (const name of ["send", "connect"]) {
    const original = Socket.prototype[name]
    Socket.prototype[name] = function (...args) {
      // The address is the only text after the first argument, which is the message or the port.
      const host = args.slice(1).find((arg) => typeof arg === "string")
      if (host !== undefined) check(host)
      return original.apply(this, args)
    }
  }
}

function blockLookups() {
  const dns = process.getBuiltinModule("node:dns")
  const names = (target) => Object.getOwnPropertyNames(target).filter((name) => /^(lookup|resolve|reverse)/.test(name))
  for (const target of [dns, dns.Resolver.prototype])
    for (const name of names(target)) {
      const original = target[name]
      target[name] = function (host, ...args) {
        if (local(String(host || "localhost"))) return original.call(this, host, ...args)
        const error = refuse(String(host))
        const done = args.findLast((arg) => typeof arg === "function")
        if (!done) throw error
        process.nextTick(done, error)
      }
    }
  for (const target of [dns.promises, dns.promises.Resolver.prototype, globalThis.Bun?.dns])
    for (const name of target ? names(target) : []) {
      const original = target[name]
      target[name] = async function (host, ...args) {
        check(String(host || "localhost"))
        return original.call(this, host, ...args)
      }
    }
}

/**
 * Bun's own clients do not use Node's sockets. Read-only and therefore open: `Bun.fetch`, `Bun.WebView`, and Bun's
 * replacements of `node-fetch`, `isomorphic-fetch` and `@vercel/fetch`. The proxy of `TestBlock` stops the fetches.
 */
function blockBun() {
  const { fetch } = globalThis
  const guarded = Object.assign((input, init) => guardedFetch(fetch, input, init), {
    preconnect: (url, ...rest) => {
      checkUrl(url)
      return fetch.preconnect(url, ...rest)
    },
  })
  globalThis.fetch = guarded
  const { prefetch } = Bun.dns
  Bun.dns.prefetch = (host, ...rest) => {
    check(host)
    return prefetch(host, ...rest)
  }
  const undici = process.getBuiltinModule("undici")
  const { request } = undici
  Object.assign(undici, {
    fetch: guarded,
    request: async (url, ...rest) => {
      checkUrl(typeof url === "string" || url instanceof URL ? url : new URL(url.path ?? "/", url.origin))
      return request(url, ...rest)
    },
  })
  const checked = (Original) =>
    new Proxy(Original, {
      construct(target, args, type) {
        checkUrl(args[0])
        checkProxy(args[1]?.proxy)
        // oxlint-disable-next-line no-restricted-globals -- genuine reflection: a subclass keeps its own type
        return Reflect.construct(target, args, type)
      },
    })
  globalThis.WebSocket = checked(globalThis.WebSocket)
  undici.WebSocket = checked(undici.WebSocket)
  undici.EventSource = checked(undici.EventSource)
  // `ws` keeps the native client to itself, but writes the address down before it connects.
  const address = Symbol("address")
  Object.defineProperty(process.getBuiltinModule("ws").prototype, "_url", {
    get() {
      return this[address]
    },
    set(url) {
      checkUrl(url)
      this[address] = url
    },
  })

  const { connect, udpSocket, file, write } = Bun
  Bun.connect = async (options) => {
    if (!options.unix && options.fd === undefined) check(options.hostname ?? "localhost")
    return connect(options)
  }
  Bun.udpSocket = async (options) => {
    if (options.connect) check(options.connect.hostname)
    const socket = await udpSocket(options)
    if (options.connect) return socket
    const { send, sendMany } = socket
    socket.send = (data, port, host) => {
      check(host)
      return send.call(socket, data, port, host)
    }
    socket.sendMany = (packets) => {
      packets.forEach((value, index) => index % 3 === 2 && check(value))
      return sendMany.call(socket, packets)
    }
    return socket
  }
  const remote = (path) => /^s3:/i.test(String(path))
  Bun.file = (path, ...rest) => {
    if (remote(path)) checkUrl(path)
    return file(path, ...rest)
  }
  Bun.write = (path, ...rest) => {
    if (remote(path)) checkUrl(path)
    return write(path, ...rest)
  }
  // Their address may come from many settings, so they are refused as a whole and named by themselves.
  for (const name of ["SQL", "sql", "postgres", "RedisClient", "redis", "S3Client", "s3", "FetchSession"])
    if (name in Bun) Bun[name] = refused(`Bun.${name}`)

  // Bun does not preload into workers by itself.
  const self = fileURLToPath(import.meta.url)
  const worker = (Original) =>
    new Proxy(Original, {
      construct: (target, [file, options], type) =>
        // oxlint-disable-next-line no-restricted-globals -- genuine reflection: a subclass keeps its own type
        Reflect.construct(target, [file, { ...options, preload: [self, ...[options?.preload ?? []].flat()] }], type),
    })
  globalThis.Worker = worker(globalThis.Worker)
  const threads = process.getBuiltinModule("node:worker_threads")
  threads.Worker = worker(threads.Worker)
}

function refused(name) {
  const stop = () => {
    throw refuse(name)
  }
  return new Proxy(function () {}, {
    apply: stop,
    construct: stop,
    get: (target, key) => (typeof key === "symbol" || key in target ? target[key] : stop()),
  })
}

function checkProxy(proxy) {
  if (proxy) checkUrl(typeof proxy === "string" ? proxy : proxy.url)
}

/** Follows redirects itself, because the client would follow one from this PC to another host unseen. */
async function guardedFetch(fetch, input, init) {
  const request = input instanceof Request ? input : undefined
  const first = request?.url ?? input?.url ?? String(input)
  checkUrl(first)
  checkProxy(init?.proxy)
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) checkProxy(process.env[name])
  if ((init?.redirect ?? request?.redirect ?? "follow") !== "follow") return fetch(input, init)

  const state = { url: first, input, init: { ...init, redirect: "manual" } }
  for (let hops = 0; hops <= 20; hops++) {
    const response = await fetch(state.input, state.init)
    const location = [301, 302, 303, 307, 308].includes(response.status) && response.headers.get("location")
    if (!location) return hops ? Object.defineProperty(response, "redirected", { value: true }) : response
    const next = new URL(location, state.url)
    checkUrl(next)
    const method = (state.init.method ?? request?.method ?? "GET").toUpperCase()
    const headers = new Headers(state.init.headers ?? request?.headers)
    const signal = state.init.signal ?? request?.signal
    const plain = response.status === 303 ? method !== "HEAD" : response.status < 303 && method === "POST"
    const body = plain ? undefined : state.init.body
    if (!plain && !body && request?.body) throw new Error("The test tool cannot send the body of a Request again")
    if (plain) for (const name of ["content-type", "content-length"]) headers.delete(name)
    if (next.origin !== new URL(state.url).origin) for (const name of ["authorization", "cookie"]) headers.delete(name)
    Object.assign(state, {
      url: next.href,
      input: next.href,
      init: { ...state.init, method: plain ? "GET" : method, headers, signal, body },
    })
  }
  throw new Error("Too many redirects")
}

if (!globalThis[loaded]) {
  globalThis[loaded] = true
  blockSockets()
  blockDatagrams()
  blockLookups()
  if (globalThis.Bun) blockBun()
  process.getBuiltinModule("node:module").syncBuiltinESMExports()
}
