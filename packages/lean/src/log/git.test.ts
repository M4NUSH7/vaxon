import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { LeanLogGit } from "./git"

const open: string[] = []
afterEach(() => {
  for (const root of open.splice(0)) rmSync(root, { recursive: true, force: true })
})

const COMMIT = "0123456789abcdef0123456789abcdef01234567"
const SECRET = "made-up text of a file outside the project"

/** A project with these files in its `.git`, next to a file that is not part of it. */
function project(files: Readonly<Record<string, string>>) {
  const root = mkdtempSync(path.join(os.tmpdir(), "lean-log-git-"))
  open.push(root)
  writeFileSync(path.join(root, "outside-secret"), SECRET)
  writeFileSync(path.join(root, "outside-commit"), COMMIT)
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, "project", ".git", name)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  return path.join(root, "project")
}

test("a HEAD that leads out of the project gives nothing", () => {
  for (const ref of ["../../outside-secret", "../../outside-commit", "refs/../../../outside-commit", "config"])
    expect(LeanLogGit.head(project({ HEAD: `ref: ${ref}\n`, config: SECRET }))).toBeUndefined()
})

test("only a commit counts as one", () => {
  expect(LeanLogGit.head(project({ HEAD: SECRET }))).toBeUndefined()
  expect(LeanLogGit.head(project({ HEAD: "ref: refs/heads/main\n", "refs/heads/main": SECRET }))).toEqual({
    branch: "main",
    commit: "",
  })
  expect(
    LeanLogGit.head(project({ HEAD: "ref: refs/heads/main\n", "packed-refs": `${SECRET} refs/heads/main\n` })),
  ).toEqual({ branch: "main", commit: "" })
})

test("a branch, a packed branch and a bare commit are read as before", () => {
  const main = { branch: "main", commit: COMMIT }
  expect(LeanLogGit.head(project({ HEAD: "ref: refs/heads/main\n", "refs/heads/main": `${COMMIT}\n` }))).toEqual(main)
  expect(
    LeanLogGit.head(project({ HEAD: "ref: refs/heads/main\n", "packed-refs": `${COMMIT} refs/heads/main\n` })),
  ).toEqual(main)
  expect(LeanLogGit.head(project({ HEAD: "ref: refs/heads/main\n" }))).toEqual({ branch: "main", commit: "" })
  const long = COMMIT.padEnd(64, "0")
  expect(LeanLogGit.head(project({ HEAD: long }))).toEqual({ branch: "", commit: long })
})
