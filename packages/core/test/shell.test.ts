import { describe, expect, test } from "bun:test"
import path from "path"
import { ShellSelect } from "@vaxon/core/shell/select"
import { which } from "@vaxon/core/util/which"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import { appExecutionAlias } from "./fixture/app-execution-alias"
import { tmpdir } from "./fixture/tmpdir"

const alias = appExecutionAlias()

const withShell = async (shell: string | undefined, fn: () => void | Promise<void>) => {
  const prev = process.env.SHELL
  if (shell === undefined) delete process.env.SHELL
  else process.env.SHELL = shell
  try {
    await fn()
  } finally {
    if (prev === undefined) delete process.env.SHELL
    else process.env.SHELL = prev
  }
}

// Puts the installed Git first on PATH the way its installer does. A Git Bash session lists mingw64/bin first instead,
// where the product finds no bash. Without Git the test fails: returning early would pass without checking anything.
const withGitBash = async (fn: (bash: string) => Promise<void>) => {
  const prev = process.env.PATH ?? ""
  const root = prev
    .split(path.delimiter)
    .filter((dir) => dir && existsSync(path.join(dir, "git.exe")))
    .flatMap((dir) => [path.resolve(dir, ".."), path.resolve(dir, "../..")])
    .find((dir) => existsSync(path.join(dir, "cmd/git.exe")) && existsSync(path.join(dir, "bin/bash.exe")))
  if (!root) throw new Error("Git for Windows was not found through PATH; this test needs its bash")
  process.env.PATH = [path.join(root, "cmd"), prev].join(path.delimiter)
  try {
    await fn(path.join(root, "bin", "bash.exe"))
  } finally {
    process.env.PATH = prev
  }
}

describe("shell", () => {
  test("normalizes shell names", () => {
    expect(ShellSelect.name("/bin/bash")).toBe("bash")
    // A Windows machine's shell path reads the same on any server.
    expect(ShellSelect.name("C:/tools/NU.EXE")).toBe("nu")
    expect(ShellSelect.name("C:/tools/PWSH.EXE")).toBe("pwsh")
    expect(ShellSelect.name("C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toBe("pwsh")
    expect(ShellSelect.name("powershell.exe")).toBe("powershell")
  })

  test("detects login shells", () => {
    expect(ShellSelect.login("/bin/bash")).toBe(true)
    expect(ShellSelect.login("C:/tools/pwsh.exe")).toBe(false)
  })

  test("falls back when configured shell cannot be resolved", async () => {
    await withShell(undefined, async () => {
      const configured = ShellSelect.resolve({ priority: "config" })
      const compatible = ShellSelect.resolve({ priority: "compat" })
      expect(ShellSelect.resolve({ priority: "config" }, "vaxon-missing-shell")).toBe(configured)
      expect(ShellSelect.resolve({ priority: "compat" }, "vaxon-missing-shell")).toBe(compatible)
    })
  })

  test("falls back for terminal-only shells when compatibility is required", () => {
    expect(ShellSelect.name(ShellSelect.resolve({ priority: "compat" }, "fish"))).not.toBe("fish")
    expect(ShellSelect.name(ShellSelect.resolve({ priority: "compat" }, "nu"))).not.toBe("nu")
  })

  test("builds command args per shell family", () => {
    expect(ShellSelect.args("/bin/sh", "echo hi")).toEqual(["-c", "echo hi"])
    expect(ShellSelect.args("/usr/bin/fish", "echo hi")).toEqual(["-c", "echo hi"])
    expect(ShellSelect.args("/bin/zsh", "echo hi")).toEqual(["+o", "nomatch", "-c", "echo hi"])
    expect(ShellSelect.args("/bin/bash", "echo hi")).toEqual(["-c", "echo hi"])
    for (const shell of ["pwsh", "powershell", "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"])
      expect(ShellSelect.args(shell, "Write-Output hi")).toEqual([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Write-Output hi",
      ])
  })

  const zsh = which("zsh")
  test.skipIf(!zsh || process.platform === "win32")("passes an unmatched zsh glob through to the command", () => {
    if (!zsh) return
    const result = Bun.spawnSync([zsh, ...ShellSelect.args(zsh, "echo vaxon-missing-*.nope; echo after")])
    expect(result.stdout.toString()).toBe("vaxon-missing-*.nope\nafter\n")
    expect(result.exitCode).toBe(0)
  })

  if (process.platform !== "win32") {
    test("resolves the environment shell without retaining a removed executable", async () => {
      await withShell(undefined, async () => {
        await using directory = await tmpdir()
        const fallback = ShellSelect.environment()
        const shell = path.join(directory.path, "preferred-shell")
        await fs.symlink("/bin/sh", shell)
        process.env.SHELL = shell
        expect(ShellSelect.environment()).toBe(shell)
        expect(ShellSelect.resolve({ priority: "config" })).toBe(shell)
        await fs.unlink(shell)
        expect(ShellSelect.environment()).toBe(fallback)
      })
    })
  }

  if (process.platform === "win32") {
    test("rejects blacklisted shells case-insensitively", async () => {
      await withShell("NU.EXE", async () => {
        expect(ShellSelect.name(ShellSelect.resolve({ priority: "compat" }))).not.toBe("nu")
      })
    })

    test("normalizes Git Bash shell paths from env", () =>
      withGitBash(async (bash) => {
        // The forward slashes tell a converted path from the Git Bash that is found without any conversion.
        const converted = bash[0].toUpperCase() + bash.slice(1).replaceAll("\\", "/")
        await withShell(`/cygdrive/${bash[0].toLowerCase()}${converted.slice(2)}`, async () => {
          expect(ShellSelect.resolve({ priority: "config" })).toBe(converted)
        })
      }))

    test("resolves /usr/bin/bash from env to Git Bash", () =>
      withGitBash(async (bash) => {
        await withShell("/usr/bin/bash", async () => {
          expect(ShellSelect.resolve({ priority: "compat" })).toBe(bash)
          expect(ShellSelect.resolve({ priority: "config" })).toBe(bash)
        })
      }))

    test("resolves bare bash to Git Bash before PATH", () =>
      withGitBash(async (bash) => {
        expect(ShellSelect.resolve({ priority: "compat" }, "bash")).toBe(bash)
        expect(ShellSelect.resolve({ priority: "config" }, "bash")).toBe(bash)
        await withShell("bash", async () => {
          expect(ShellSelect.resolve({ priority: "compat" })).toBe(bash)
          expect(ShellSelect.resolve({ priority: "config" })).toBe(bash)
        })
      }))

    test("resolves bare PowerShell shells", async () => {
      const shell = which("pwsh") || which("powershell")
      if (!shell) throw new Error("PowerShell was not found through PATH; every Windows has it")
      await withShell(path.win32.basename(shell), async () => {
        expect(ShellSelect.resolve({ priority: "config" })).toBe(shell)
      })
    })

    // Store installs of PowerShell 7 are app execution aliases; stat throws EACCES for them. Skipped where no
    // Microsoft Store app is installed for the user; see the fixture.
    test.skipIf(!alias)("resolves a configured app execution alias", () => {
      expect(ShellSelect.resolve({ priority: "config" }, alias!.file)).toBe(alias!.file)
    })
  }
})
