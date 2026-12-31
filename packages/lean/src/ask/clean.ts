export * as LeanAskClean from "./clean.js"

import { LeanSecrets } from "../secrets.js"

const PRIVATE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g
const HEADER = /\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{12,}/g

/** Every line of it, so that the lines after it keep their numbers. */
const removed = (secret: string) => secret.replace(/[^\r\n]+/g, LeanSecrets.REMOVED)

/** The text without its secrets and with as many lines as before. */
export function text(value: string) {
  const known = LeanSecrets.knownSecrets(process.env)
  const values = known.reduce((current, secret) => current.replaceAll(secret, removed(secret)), value)
  const shapes = values.replace(PRIVATE, removed).replace(HEADER, `$1$2${LeanSecrets.REMOVED}`)
  return LeanSecrets.redact(shapes, known)
}
