// Stands in for RTK and for a test runner; which one it is follows from the name of the built program.
import path from "node:path"

const name = path.basename(process.execPath).replace(/\.exe$/i, "")
const [first, second, third] = process.argv.slice(2)

if (name === "rtk") {
  const text = await Bun.stdin.text()
  // The words "break the filter" make the stand-in fail, as RTK does on an error of its own.
  if (first !== "pipe" || second !== "-f" || text.includes("break the filter")) process.exit(2)
  // Like a real filter that misses the failure, it can report success for a failed run.
  const failed = text.split("\n").filter((line) => line.includes("FAILED") && !text.includes("hide the failure"))
  console.log([`filter ${third} telemetry ${process.env.RTK_TELEMETRY_DISABLED}`, ...failed].join("\n"))
}

if (name === "pytest") {
  for (let index = 0; index < 300; index++) console.log(`case ${index} passed`)
  if (first === "green") process.exit(0)
  console.log("FAILED case_bad - boom")
  process.exit(3)
}
