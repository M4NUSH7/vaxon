export * as LeanMemoryWords from "./words.js"

const MAX = 32

const COMMON = new Set(
  (
    "about after again all also am an and any are as at be because been before being both but by can could did do does " +
    "doing done down each few for from further had has have having he her here hers him his how if in into is it its " +
    "just may me might more most must my no not now of off on once only or other our ours out over own per same shall " +
    "she should so some such than that the their theirs them then there these they this those through to too under " +
    "until up upon us very was we were what when where which while who whom why will with without would yet you your yours"
  ).split(" "),
)

/** One name: snake_case, CamelCase, `a::b`, a path or a file name. */
const isName = (token: string) => /[_/\\]|::|[^.]\.+[^.]/u.test(token) || /^.\P{Lu}*\p{Lu}/su.test(token)

/** Words of 3 or more characters in lower case, without common ones; names and paths stay whole. */
export function keywords(text: string): readonly string[] {
  const words = text.split(/[^\p{Alphabetic}\p{N}_:/\\.-]+/u).flatMap((token) => {
    const name = token.replace(/^[:/\\.-]+|[:/\\.-]+$/g, "")
    return isName(name) ? [name] : name.split(/[^\p{Alphabetic}\p{N}]+/u)
  })
  const kept = words.map((word) => word.toLowerCase()).filter((word) => [...word].length >= 3 && !COMMON.has(word))
  return [...new Set(kept)].slice(0, MAX)
}

/** The search for a text, every word quoted; nothing when no word is left. */
export function query(text: string) {
  const words = keywords(text)
  return words.length ? words.map((word) => `"${word.replaceAll('"', '""')}"`).join(" OR ") : undefined
}

/** How much two texts share, 0 to 1. */
export function overlap(left: string, right: string) {
  const [a, b] = [new Set(keywords(left)), new Set(keywords(right))]
  const all = a.union(b).size
  return all ? a.intersection(b).size / all : 0
}

/** One line without control characters, in the form the database keeps. */
export const line = (text: string) =>
  text
    .toWellFormed()
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim()

/** Whether two facts say the same beyond doubt; anything less certain is for the decision model. */
export const same = (left: string, right: string) => plain(left) === plain(right)
const plain = (text: string) => line(text).replace(/[.!]+$/, "")
