// Draws the page from the data on its standard input, as a browser would, and prints the HTML.
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

// Loaded by address: the page has its own type check, with React where this package has Solid.
const app = new URL("../../../page/app/", import.meta.url).href
const { default: App } = await import(`${app}App.tsx`)
const { StoreProvider } = await import(`${app}store.tsx`)

const start = JSON.parse(await Bun.stdin.text())
console.log(renderToStaticMarkup(createElement(StoreProvider, { start }, createElement(App))))
