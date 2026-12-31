export * as LeanSecrets from "./secrets.js"

declare const process: { readonly env: Readonly<Record<string, string | undefined>> } // the page has no types for it

export const REMOVED = "[removed]"

// Words that follow the name of a secret, as in API_KEY_2 or STRIPE_SECRET_KEY_TEST.
const AFTER = String.raw`V?\d+(?!\d)|PROD|PRODUCTION|DEV|DEVELOPMENT|TEST|STAGING|LIVE|OLD|NEW|BACKUP|PRIMARY|SECONDARY|BASE64|B64`
const SUFFIX = new RegExp(`^(?:${AFTER})$`)
const SECRET =
  /(?:TOKEN|SECRET|SECRETS|PASSWORD|PASSWD|PASSPHRASE|APIKEY|APIKEYS|AUTHKEY|ACCESSKEY|SECRETKEY|PRIVATEKEY|CREDENTIAL|CREDENTIALS)$|^(?:KEY|KEYS|PAT|DSN|AUTHORIZATION)$/
// Too short to stand for a secret alone: PASS and AUTH need a word in front, as in DB_PASS.
const SECOND = /^(?:PASS|PWD|AUTH)$/

// Secrets whose names do not say so.
const UNMARKED = new Set(["SSHPASS", "DOCKER_AUTH_CONFIG"])

/** Names of variables that hold a secret, whatever their value is. */
export const isSecretName = (name: string) => {
  // It holds the name of a setting of git; what is secret there is the value beside it.
  if (/^GIT_CONFIG_KEY_\d+$/i.test(name)) return false
  if (/^(?:AWS|AZURE)_.*(?:KEY|TOKEN|SECRET)/i.test(name) || UNMARKED.has(name.toUpperCase())) return true
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean)
  const last = words.findLastIndex((word) => !SUFFIX.test(word))
  // A number can stand right behind the word, as in MISTRAL_KEY2.
  const word = words[last]?.replace(/\d+$/, "") ?? ""
  return SECRET.test(word) || (last > 0 && SECOND.test(word))
}

// Shapes that are a secret wherever they stand.
const SHAPES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g,
  /\bA(?:KIA|SIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  /\b(?:sk|rk|whsec)_[A-Za-z0-9_]{16,}/g,
  /\b(?:gsk|npm|hf|r8|fw|dop_v1)_[A-Za-z0-9]{20,}/g,
  /\b(?:glpat|nvapi|tvly|pypi)-[A-Za-z0-9_-]{20,}/g,
  /\b(?:xai|pplx)-[A-Za-z0-9]{20,}/g,
  /\bATATT[A-Za-z0-9_=-]{20,}/g,
  /\bya29\.[A-Za-z0-9_-]{20,}/g,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
  /\b(?:AccountKey|SharedAccessKey|SharedAccessSignature)=[^;\s]{16,}/gi,
]
// An address with a password or token in it; the length of its first part is limited to keep long text fast.
const ADDRESS = /\b([a-z][a-z0-9+.-]{0,30}:\/\/)(?:[^\s/:@]*:[^\s/@]+|[A-Za-z0-9_-]{20,})@/gi
const HEADER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g

const WORDS =
  "(?:api|access|secret|private|auth)[_-]?keys?|token|secrets?|password|passwd|passphrase|authorization|sshpass|[_-](?:pass|pwd)"
const BEHIND = `(?:[_-]?(?:${AFTER}))*`
const IS = String.raw`["']?\s*[:=]\s*["']?`
const VALUE = String.raw`(?!\[removed\])[^\s"',;&]{8,}`
const NAMED = [
  new RegExp(`((?:${WORDS})${BEHIND}${IS})${VALUE}`, "gi"),
  // These words also name ordinary things in code, so only the spelling of a variable counts.
  new RegExp(
    String.raw`(\b(?!GIT_CONFIG_KEY_)[A-Z0-9_]*_(?:KEYS?|CREDENTIALS?|PAT|DSN|AUTH)${BEHIND}${IS})${VALUE}`,
    "g",
  ),
  // A plain "key" is a secret only with a value that looks like one.
  new RegExp(String.raw`(key${BEHIND}${IS})(?=[A-Za-z]*\d)[A-Za-z0-9]{24,}(?![A-Za-z0-9])`, "gi"),
  // An option of a command, with its value behind a space.
  new RegExp(String.raw`((?<![\w-])--(?:[\w-]*-)?(?:${WORDS}|pass|pwd)${BEHIND}\s+["']?)(?!-)${VALUE}`, "gi"),
]

const remembered = new Set<() => readonly string[]>()

/** Lets `redact` know keys that stand in the settings, until the returned function is called. */
export function remember(values: () => readonly string[]) {
  remembered.add(values)
  return () => void remembered.delete(values)
}

/** Values of secret variables and keys of the settings, longest first; short ones would match ordinary text. */
export const knownSecrets = (env: Readonly<Record<string, string | undefined>>) =>
  [
    ...Object.entries(env).flatMap(([name, value]) => (value && isSecretName(name) ? [value] : [])),
    ...[...remembered].flatMap((values) => values()),
  ]
    .filter((value) => value.length >= 8)
    .toSorted((left, right) => right.length - left.length)

// [SOT:policy:secrets] everything written to a file or sent to a decision model goes through this
export function redact(text: string, known: readonly string[] = knownSecrets(process.env)) {
  const values = known.reduce((current, secret) => current.replaceAll(secret, REMOVED), text)
  const shapes = SHAPES.reduce((current, shape) => current.replace(shape, REMOVED), values)
  const signed = shapes.replace(ADDRESS, `$1${REMOVED}@`).replace(HEADER, `$1 ${REMOVED}`)
  return NAMED.reduce((current, named) => current.replace(named, `$1${REMOVED}`), signed)
}

export const hasSecret = (text: string, known?: readonly string[]) => redact(text, known) !== text
