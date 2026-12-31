// Asks a server on this PC, whose address is the argument, in the ways the block touches.
const base = process.argv[2]
const answer = async (...args) => {
  const response = await fetch(...args)
  return [response.status, response.redirected, new URL(response.url).pathname, await response.text()]
}
const post = { method: "POST", body: "text" }
console.log(
  JSON.stringify({
    plain: await answer(`${base}/end`, post),
    changed: await answer(`${base}/302`, post),
    kept: await answer(`${base}/307`, post),
    manual: await answer(`${base}/302`, { redirect: "manual" }),
    outside: await fetch(`${base}/outside`).catch((error) => error.message),
  }),
)
