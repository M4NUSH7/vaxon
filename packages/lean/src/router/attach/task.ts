export * as LeanRouteTask from "./task.js"

import path from "node:path"
import { Glob } from "@vaxon/util/glob"
import type { TaskKind } from "../../lines.js"

export interface Attached {
  readonly uri: string
  readonly name?: string
}

export interface Described {
  readonly kind: TaskKind
  readonly risk: "normal" | "high"
  /** Paths the message attaches or mentions, with forward slashes. */
  readonly files: readonly string[]
  readonly hasImages: boolean
}

/** Sign-in, encryption, payment, data migration and secrets. */
const RISK =
  /\b(sign[- ]?(in|up)|log[- ]?in|auth(n|z|entication|orization|enticate|orize)?|oauth|passwords?|credentials?|secrets?|api[- ]?keys?|(access|refresh|session) tokens?|encrypt\w*|decrypt\w*|cryptograph\w*|payments?|billing|checkout|migrat\w+)\b/i

const KINDS: readonly (readonly [TaskKind, RegExp])[] = [
  ["review", /\b(review|audit)\b/i],
  ["fix", /\b(fix(es|ed)?|bugs?|broken|crash\w*|errors?|fail(s|ed|ing|ure)?)\b/i],
  ["refactor", /\b(refactor\w*|rename|clean ?up|restructure|simplify|extract)\b/i],
  ["docs", /\b(docs?|documentation|readme|changelog)\b/i],
  ["question", /^\s*(what|why|how|does|do|is|are|can|could|should|explain)\b|\?\s*$/i],
  ["explore", /\b(find|search|where|explore|look for|list all)\b/i],
]

const MENTIONED = /(?:[\w.-]+[\\/])+[\w.-]*\w|\b[\w-]+(?:\.[\w-]+)*\.(?:[cm]?[jt]sx?|json[c]?|md|py|go|rs|java|rb|php|c|h|cpp|cs|sql|ya?ml|toml|css|html|sh|env)\b/g

const IMAGE = /^data:image\/|\.(png|jpe?g|gif|webp|bmp)$/i

export function describe(input: {
  readonly text: string
  readonly agent: string
  readonly attached: readonly Attached[]
  readonly riskPaths: readonly string[]
}): Described {
  const named = input.attached.map((file) => file.name ?? (file.uri.startsWith("data:") ? "" : file.uri))
  const files = [...new Set([...named, ...(input.text.match(MENTIONED) ?? [])])]
    .filter(Boolean)
    .map((file) => file.replaceAll("\\", "/").replace(/^\.\//, ""))
  const risky =
    RISK.test(input.text) ||
    files.some(
      (file) =>
        RISK.test(file.replaceAll(/[/._]/g, " ")) ||
        input.riskPaths.some((pattern) => Glob.match(pattern, file) || Glob.match(`**/${pattern}`, file)),
    )
  const kind =
    input.agent === "explore"
      ? "explore"
      : /review/i.test(input.agent)
        ? "review"
        : (KINDS.find(([, pattern]) => pattern.test(input.text))?.[0] ?? "feature")
  return {
    kind,
    risk: risky ? "high" : "normal",
    files,
    hasImages: input.attached.some(
      (file) => IMAGE.test(file.uri) || IMAGE.test(path.extname(file.name ?? "")),
    ),
  }
}
