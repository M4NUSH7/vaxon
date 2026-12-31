import fs from "node:fs/promises"
import path from "node:path"

const names = (value) => (value ?? "").split(",").filter(Boolean)
const failWrite = new Set(names(process.env.LEAN_TEST_FAIL_WRITE))
const failRestore = new Set(names(process.env.LEAN_TEST_FAIL_RESTORE))
const original = fs.writeFile
const writes = new Map()

fs.writeFile = async (file, ...rest) => {
  const name = path.basename(String(file))
  const count = (writes.get(name) ?? 0) + 1
  writes.set(name, count)
  if ((count === 1 && failWrite.has(name)) || (count === 2 && failRestore.has(name))) {
    const error = new Error("disk is full")
    error.code = "ENOSPC"
    throw error
  }
  return original.call(fs, file, ...rest)
}
