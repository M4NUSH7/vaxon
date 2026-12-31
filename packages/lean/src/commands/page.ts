export * as LeanPageLink from "./page.js"

import { rmSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import path from "node:path"
import { openPath, openUrl } from "@vaxon/util/open"
import type { Tui } from "../tui.js"
import { message } from "./edit.js"

export interface Browse {
  readonly platform?: NodeJS.Platform
  readonly opener?: {
    readonly url: (url: string) => Promise<unknown>
    readonly file: (file: string) => Promise<unknown>
  }
  readonly keepMs?: number
}

/** Opens a link in the browser through a file of the user alone: other users can read the arguments of a program. */
export async function browse(
  link: string,
  { platform = process.platform, opener = { url: openUrl, file: openPath }, keepMs = 60_000 }: Browse = {},
) {
  // Windows hides the arguments from other users, and there an editor may open the file.
  if (platform === "win32") return void (await opener.url(link))
  const folder = await mkdtemp(path.join(tmpdir(), "vaxon-open-"))
  const remove = () => {
    process.off("exit", remove)
    rmSync(folder, { recursive: true, force: true })
  }
  process.on("exit", remove)
  try {
    const file = path.join(folder, "open.html")
    const target = link.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${target}">`
    await writeFile(file, html, { mode: 0o600, flag: "wx" })
    await opener.file(file)
  } catch (error) {
    remove()
    throw error
  }
  // The browser reads the file a moment after its program has started.
  setTimeout(remove, keepMs).unref()
}

/** Opens the page signed in. The link holds a one-time code: it goes to the browser only, never to a message or a log. */
export async function open(tui: Tui, browser: (url: string) => Promise<unknown>) {
  const { client, ui } = tui.context
  const fail = (text: string) => ui.toast.show({ variant: "error", message: text, duration: 10_000 })
  const info = await client.server.info().catch((error: unknown) => void fail(message(error)))
  if (!info) return
  const address = info.urls.find((url) => ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname))
  if (!address || info.hostname !== hostname())
    return fail("The page opens only on the computer where the engine runs, and there only at an address of its own")
  const url = new URL("/observability", address)
  const plain = url.href
  const pairing = await client.server.pair().catch((error: unknown) => void fail(message(error)))
  if (!pairing) return
  url.hash = `pair=${pairing.code}`
  await browser(url.href).then(
    () =>
      ui.toast.show({
        variant: "success",
        message: `The page is open in your browser. If it is not, open ${plain} and sign in there`,
        duration: 10_000,
      }),
    // The error is left out, because it can hold the link.
    () =>
      ui.dialog.alert({
        title: "The browser could not be opened",
        message: `Open this address on this computer and sign in there:\n${plain}`,
      }),
  )
}
