// Runs in Bun or Node, tries one host through every client and prints the error of each as JSON.
// Usage: <runtime> clients.mjs <host> [the clients of Bun that only a proxy can stop]
import dgram from "node:dgram"
import dns, { lookup } from "node:dns"
import dnsPromises from "node:dns/promises"
import http, { get } from "node:http"
import http2 from "node:http2"
import https from "node:https"
import net from "node:net"
import tls from "node:tls"

const [host, open] = process.argv.slice(2)
const url = `http://${host}/`
const secure = `https://${host}/`
const socket = `ws://${host}/`
const failure = (emitter) => new Promise((_, reject) => emitter.on("error", reject))
const event = (target) => new Promise((_, reject) => (target.onerror = (item) => reject(item.error ?? item)))
const callback = (run) => new Promise((resolve, reject) => run((error) => (error ? reject(error) : resolve())))

const node = {
  fetch: () => fetch(secure),
  "fetch of a Request": () => fetch(new Request(url)),
  "http.request": () => failure(http.request(url).end()),
  "http.get": () => failure(get({ host })),
  "https.get": () => failure(https.get(secure)),
  http2: () => failure(http2.connect(secure)),
  "net.connect": () => failure(net.connect(80, host)),
  "net.createConnection": () => failure(net.createConnection({ host, port: 80 })),
  "net.Socket": () => failure(new net.Socket().connect(80, host)),
  "tls.connect": () => failure(tls.connect({ host, port: 443 })),
  "dns.lookup": () => callback((done) => lookup(host, done)),
  "dns.resolve4": () => callback((done) => dns.resolve4(host, done)),
  "dns.Resolver": () => callback((done) => new dns.Resolver().resolve4(host, done)),
  "dns.promises.lookup": () => dnsPromises.lookup(host),
  "dns.promises.Resolver": () => new dnsPromises.Resolver().resolve4(host),
  "dgram.send": () => callback((done) => dgram.createSocket("udp4").send("x", 9, host, done)),
  "dgram.connect": () => callback((done) => dgram.createSocket("udp4").connect(9, host, done)),
}

const bun = async () => {
  const undici = await import("undici")
  const { connect } = await import("bun")
  const { default: Ws } = await import("ws")
  return {
    WebSocket: () => event(new WebSocket(socket)),
    "fetch.preconnect": async () => fetch.preconnect(url),
    ws: () => failure(new Ws(socket)),
    "undici.fetch": () => undici.fetch(url),
    "undici.request": () => undici.request(url),
    "undici.WebSocket": () => event(new undici.WebSocket(socket)),
    "undici.EventSource": () => event(new undici.EventSource(url)),
    "Bun.connect": () => Bun.connect({ hostname: host, port: 80, socket: { data() {} } }),
    "connect of bun": () => connect({ hostname: host, port: 80, socket: { data() {} } }),
    "Bun.udpSocket": async () => (await Bun.udpSocket({})).send("x", 9, host),
    "Bun.udpSocket connected": () => Bun.udpSocket({ connect: { hostname: host, port: 9 } }),
    "Bun.dns.lookup": () => Bun.dns.lookup(host),
    "Bun.dns.prefetch": async () => Bun.dns.prefetch(host, 80),
    "Bun.SQL": () => new Bun.SQL(`postgres://${host}/x`)`select 1`,
    "Bun.RedisClient": () => new Bun.RedisClient(`redis://${host}`).get("x"),
    "Bun.S3Client": () => new Bun.S3Client({ endpoint: secure, bucket: "x" }).file("x").text(),
    "Bun.file": () => Bun.file(`s3://${host}/x`).text(),
    Worker: () => {
      const code = `fetch("${url}").catch((error) => postMessage(error.message))`
      const worker = new Worker(URL.createObjectURL(new Blob([code])))
      return new Promise((_, reject) => (worker.onmessage = (message) => reject(new Error(message.data))))
    },
  }
}

const proxied = async () => ({
  "Bun.fetch": () => Bun.fetch(url),
  "node-fetch": async () => (await import("node-fetch")).default(secure),
})

const clients = open ? await proxied() : { ...node, ...(globalThis.Bun ? await bun() : {}) }
const results = await Promise.all(
  Object.entries(clients).map(async ([name, run]) => {
    const late = new Promise((resolve) => setTimeout(resolve, 5000, "no answer"))
    const attempt = Promise.resolve()
      .then(run)
      .then(
        () => "no error",
        (error) => error.cause?.message ?? error.message,
      )
    return [name, await Promise.race([attempt, late])]
  }),
)
console.log(JSON.stringify(Object.fromEntries(results)))
process.exit(0)
