import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, unlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ChecksFiles } from "./files"

const made: string[] = []
afterAll(async () => {
  for (const folder of made) await rm(folder, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 })
})

async function folder() {
  const root = await mkdtemp(path.join(os.tmpdir(), "vaxon-checks-"))
  made.push(root)
  return root
}

function git(cwd: string, ...args: string[]) {
  const own = [
    "user.name=test",
    "user.email=test@example.invalid",
    "commit.gpgsign=false",
    "protocol.file.allow=always",
  ]
  const ran = Bun.spawnSync(["git", ...own.flatMap((value) => ["-c", value]), ...args], { cwd })
  expect(ran.exitCode, ran.stderr.toString()).toBe(0)
}

/** A repository with one commit, to be edited in every way. */
async function repository(root: string) {
  await mkdir(root, { recursive: true })
  git(root, "init", "-q")
  await Bun.write(path.join(root, ".gitignore"), "out/\n")
  await Bun.write(path.join(root, "src/a.ts"), "one")
  await Bun.write(path.join(root, "gone.ts"), "one")
  git(root, "add", ".")
  git(root, "commit", "-q", "-m", "first")
  return root
}

async function edit(root: string) {
  await Bun.write(path.join(root, "src/a.ts"), "two")
  await Bun.write(path.join(root, "new.ts"), "one")
  await Bun.write(path.join(root, "out/built.js"), "one")
  await unlink(path.join(root, "gone.ts"))
}

/** Edits the folder `inner` of a project and returns what is seen of it. */
async function seen(root: string, inner: string) {
  const before = await ChecksFiles.take(root, process.env)
  await edit(path.join(root, inner))
  return ChecksFiles.changed(before, await ChecksFiles.take(root, process.env, before))
}

describe("what a turn changed", () => {
  for (const git of [false, true])
    test(`added, edited and removed files, ${git ? "in a git repository without ignored ones" : "without git"}`, async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "vaxon-checks-"))
      made.push(root)
      if (git) expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode).toBe(0)
      const write = (name: string, text: string) => Bun.write(path.join(root, name), text)
      await write(".gitignore", "out/\n")
      await write("src/a.ts", "one")
      await write("gone.ts", "one")
      await write("same.ts", "one")
      const before = await ChecksFiles.take(root, process.env)
      await write("src/a.ts", "two")
      await write("new.ts", "one")
      await write("same.ts", "one")
      await write("out/built.js", "one")
      await write(".lean/session.jsonl", "one")
      await write("node_modules/x/index.js", "one")
      await unlink(path.join(root, "gone.ts"))
      const after = await ChecksFiles.take(root, process.env, before)
      expect(ChecksFiles.changed(before, after)).toEqual([
        "gone.ts",
        "new.ts",
        ...(git ? [] : ["out/built.js"]),
        "src/a.ts",
      ])
    })

  test("in a nested repository", async () => {
    const root = await repository(await folder())
    await repository(path.join(root, "nested"))
    expect(await seen(root, "nested")).toEqual(["nested/gone.ts", "nested/new.ts", "nested/src/a.ts"])
  })

  test("in a nested repository among more files than are read at once", async () => {
    const root = await repository(await folder())
    await repository(path.join(root, "nested"))
    for (const inner of ["", "nested"])
      for (let index = 0; index < 150; index++) await Bun.write(path.join(root, inner, `many/${index}.ts`), "one")
    const before = await ChecksFiles.take(root, process.env)
    expect(before.size).toBe(306)
    await edit(path.join(root, "nested"))
    const after = await ChecksFiles.take(root, process.env, before)
    expect(ChecksFiles.changed(before, after)).toEqual(["nested/gone.ts", "nested/new.ts", "nested/src/a.ts"])
  })

  test("in a submodule", async () => {
    const root = await repository(await folder())
    git(root, "submodule", "--quiet", "add", await repository(await folder()), "libs/sub")
    expect(await seen(root, "libs/sub")).toEqual(["libs/sub/gone.ts", "libs/sub/new.ts", "libs/sub/src/a.ts"])
  })

  test("in a nested repository inside a submodule, and in a submodule inside a nested repository", async () => {
    const source = await repository(await folder())
    const root = await repository(await folder())
    git(root, "submodule", "--quiet", "add", source, "sub")
    await repository(path.join(root, "sub/nested"))
    git(await repository(path.join(root, "nested")), "submodule", "--quiet", "add", source, "sub")
    for (const inner of ["sub/nested", "nested/sub"])
      expect(await seen(root, inner)).toEqual([`${inner}/gone.ts`, `${inner}/new.ts`, `${inner}/src/a.ts`])
  })

  test("but not in a nested repository that git ignores", async () => {
    const root = await repository(await folder())
    await repository(path.join(root, "out/nested"))
    expect(await seen(root, "out/nested")).toEqual([])
  })

  test("in a nested repository that git cannot read, ignored files too", async () => {
    const root = await repository(await folder())
    await Bun.write(path.join(await repository(path.join(root, "nested")), ".git/index"), "broken")
    expect(await seen(root, "nested")).toEqual([
      "nested/gone.ts",
      "nested/new.ts",
      "nested/out/built.js",
      "nested/src/a.ts",
    ])
  })

  test("in the folder of a submodule that is not checked out, from the project and from the folder", async () => {
    const root = await repository(await folder())
    git(root, "submodule", "--quiet", "add", await repository(await folder()), "sub")
    git(root, "submodule", "--quiet", "deinit", "--force", "sub")
    const before = await ChecksFiles.take(root, process.env)
    const inside = await ChecksFiles.take(path.join(root, "sub"), process.env)
    await Bun.write(path.join(root, "sub/new.ts"), "one")
    expect(ChecksFiles.changed(before, await ChecksFiles.take(root, process.env, before))).toEqual(["sub/new.ts"])
    expect(ChecksFiles.changed(inside, await ChecksFiles.take(path.join(root, "sub"), process.env))).toEqual(["new.ts"])
  })

  test("a link to a folder is not followed", async () => {
    const root = await repository(await folder())
    // Not to itself: git for Windows walks into a junction to its own repository.
    await symlink(await repository(await folder()), path.join(root, "other"), "junction")
    expect([...(await ChecksFiles.take(root, process.env)).keys()].toSorted()).toEqual([
      ".gitignore",
      "gone.ts",
      "src/a.ts",
    ])
  })
})
