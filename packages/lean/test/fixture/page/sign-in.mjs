// Opens the address given as argument as a new page of the browser would, signs in and prints what the page then has.
const address = new URL(process.argv[2])
const send = globalThis.fetch
globalThis.location = address
globalThis.history = { replaceState: (_state, _title, next) => (address.href = new URL(next, address).href) }
globalThis.fetch = (url, init) => send(new URL(url, address), init)

// Loaded by address: the page has its own type check.
const client = await import(new URL("../../../page/app/client.ts", import.meta.url).href)
const signedIn = await client.signIn()
const projects = await client.projects().catch((error) => error.status)
console.log(JSON.stringify({ signedIn, projects, shown: address.href }))
