import { appendFileSync } from "node:fs"
import { createServer } from "node:http"

// Stands in for a running Vaxon background service: it answers as a healthy one and logs every connection and request.
const [log, port] = process.argv.slice(2)
if (log === undefined || port === undefined) throw new Error("Missing stock service arguments")
createServer((request, response) => {
  appendFileSync(log, `${request.method} ${request.url}\n`)
  response.setHeader("content-type", "application/json")
  response.end(JSON.stringify({ version: "local", pid: process.pid, urls: [], paths: { tmp: "" } }))
})
  .on("connection", () => appendFileSync(log, "connection\n"))
  .listen(Number(port), "127.0.0.1", () => console.log("ready"))
