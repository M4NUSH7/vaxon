export * as LeanSecrets from "./secrets.js"

export const REMOVED = "[removed]"

/** Names of variables that hold a secret, whatever their value is. */
export const isSecretName = (name: string) =>
  /(?:^|_)(?:API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIALS?|AUTHORIZATION|PAT|DSN)$/i.test(name) ||
  /^(?:AWS|AZURE)_.*(?:KEY|TOKEN|SECRET)/i.test(name)

// Shapes that are a secret wherever they stand.
const SHAPES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g,
  /\bA(?:KIA|SIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
]
const HEADER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g
const NAMED =
  /((?:api[_-]?key|token|secret|password|passphrase|authorization)["']?\s*[:=]\s*["']?)(?!\[removed\])[^\s"',;&]{8,}/gi

/** Values of secret variables, longest first; short ones would match ordinary text. */
export const knownSecrets = (env: Readonly<Record<string, string | undefined>>) =>
  Object.entries(env)
    .flatMap(([name, value]) => (value && value.length >= 8 && isSecretName(name) ? [value] : []))
    .toSorted((left, right) => right.length - left.length)

// [SOT:policy:secrets] everything written to a file or sent to a decision model goes through this
export function redact(text: string, known: readonly string[] = knownSecrets(process.env)) {
  const values = known.reduce((current, secret) => current.replaceAll(secret, REMOVED), text)
  const shapes = SHAPES.reduce((current, shape) => current.replace(shape, REMOVED), values)
  return shapes.replace(HEADER, `$1 ${REMOVED}`).replace(NAMED, `$1${REMOVED}`)
}

export const hasSecret = (text: string, known?: readonly string[]) => redact(text, known) !== text
