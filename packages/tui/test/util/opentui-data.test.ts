import { expect, test } from "bun:test"
import os from "node:os"
import path from "node:path"

const root = path.join(import.meta.dir, "../..")
const fixture = path.join(root, "test/fixture/opentui-data.ts")

// A process of its own for each interface, so that neither passes because the other one was loaded.
test.each(["src/index.tsx", "src/mini/index.ts", "src/mini/runtime.lifecycle.ts"])(
  "%s keeps OpenTUI's grammar cache in the vaxon data folder",
  async (entry) => {
    const data = path.join(os.tmpdir(), "vaxon-opentui-data")
    const child = Bun.spawn([process.execPath, "--no-install", fixture, path.join(root, entry)], {
      cwd: root,
      env: { ...process.env, XDG_DATA_HOME: data },
      stdout: "pipe",
      stderr: "inherit",
    })
    expect((await new Response(child.stdout).text()).trim()).toBe(path.join(data, "vaxon"))
    expect(await child.exited).toBe(0)
  },
  30_000,
)
