import path from "node:path"
import { parse, type ParseError } from "jsonc-parser"

export interface Broken {
  readonly message: string
  /** Line of the problem, from 1, when the parser names one. */
  readonly line?: number
}

const scripts: Readonly<Record<string, "ts" | "tsx" | "jsx">> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "jsx",
  ".mjs": "jsx",
  ".cjs": "jsx",
  ".jsx": "jsx",
}

/** What is wrong with the syntax of a file; nothing when it parses or its kind is not checked. */
export function broken(file: string, text: string): Broken | undefined {
  const extension = path.extname(file).toLowerCase()
  if (extension === ".json" || extension === ".jsonc") return json(text)
  // The other parsers come with Bun; without it these files are not checked.
  if (typeof Bun === "undefined") return
  const loader = scripts[extension]
  try {
    // `scanImports` only parses: it never resolves or runs a macro that the file imports.
    // An interpreter line is no script text; without its characters the numbers of the other lines stay.
    if (loader) new Bun.Transpiler({ loader }).scanImports(text.replace(/^#!.*/, ""))
    else if (extension === ".toml") Bun.TOML.parse(text)
    else if (extension === ".yaml" || extension === ".yml") Bun.YAML.parse(text)
  } catch (error) {
    return described(error)
  }
}

/** A field that the parser of Bun does not know and takes for an error. */
const accessor = /\baccessor[ \t]+[\p{L}_$#["']/u

/** A refusal is only for a change that breaks a file which parsed before. */
export function breaks(file: string, before: string, after: string) {
  if (path.extname(file).toLowerCase() in scripts && (accessor.test(before) || accessor.test(after))) return
  const problem = broken(file, after)
  if (!problem || broken(file, before)) return
  return problem
}

function json(text: string): Broken | undefined {
  const errors: ParseError[] = []
  parse(text, errors, { allowTrailingComma: true, allowEmptyContent: true })
  const first = errors[0]
  if (first) return { message: "The JSON does not parse", line: text.slice(0, first.offset).split("\n").length }
}

function described(error: unknown): Broken {
  const first = (error instanceof AggregateError ? error.errors[0] : error) as {
    readonly message?: string
    readonly position?: { readonly line?: number } | null
  }
  const line = first.position?.line
  return { message: first.message ?? String(error), ...(line ? { line } : {}) }
}

const around = 3

/** The lines of a text around a line, numbered like Read output. */
export function excerpt(text: string, line: number) {
  const from = Math.max(0, line - 1 - around)
  return text
    .split("\n")
    .slice(from, line + around)
    .map((value, index) => `${from + index + 1}: ${value.replace(/\r$/, "").slice(0, 200)}`)
    .join("\n")
}
