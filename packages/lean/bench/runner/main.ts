// Usage, and the same again to go on after a stop: bun bench/runner/main.ts <setup.jsonc> <out folder> [--runs 3] [--seed 1] [--max 10] [--limit-usd 20] [--half tuning|held]
import path from "node:path"
import { parseArgs } from "node:util"
import { parse } from "jsonc-parser"
import { held, tasks, tuning } from "../tasks/index.js"
import { LeanBenchRun } from "./run.js"

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    runs: { type: "string", default: "3" },
    seed: { type: "string", default: "1" },
    max: { type: "string" },
    "limit-usd": { type: "string" },
    decisions: { type: "string" },
    half: { type: "string" },
  },
})
const [file, out] = positionals
if (!file || !out) throw new Error("Name the setup file and a folder for the results.")

const count = (name: string, text: string) => {
  const value = Number(text)
  if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} is a whole number above 0.`)
  return value
}
const halves: Record<string, typeof tasks> = { tuning, held }
if (values.half !== undefined && !Object.hasOwn(halves, values.half)) throw new Error("--half is tuning or held.")
const { pass_env: passed = [], ...setup } = parse(await Bun.file(file).text())
// The setup file names the variables that hold keys; their values stay out of it.
const env = Object.fromEntries(
  (passed as string[]).map((name) => {
    const value = process.env[name]
    if (value === undefined) throw new Error(`${name} is not set.`)
    return [name, value]
  }),
)

const report = await LeanBenchRun.bench({
  tasks: values.half === undefined ? tasks : halves[values.half]!,
  setup: { decisions: [], ...setup, env },
  out: path.resolve(out),
  runs: count("runs", values.runs),
  seed: count("seed", values.seed),
  ...(values.max === undefined ? {} : { max: count("max", values.max) }),
  ...(values["limit-usd"] === undefined ? {} : { limitUsd: Number(values["limit-usd"]) }),
  ...(values.decisions === undefined ? {} : { decisions: path.resolve(values.decisions) }),
})
process.stdout.write(
  `${JSON.stringify({ half: values.half, summary: report.summary, skipped: report.skipped }, null, 2)}\n`,
)
if (report.stopped) {
  process.stderr.write(`${report.stopped}\n`)
  process.exitCode = 1
}
// A program that could not be ended would keep the benchmark open.
process.stdout.write("", () => process.exit())
