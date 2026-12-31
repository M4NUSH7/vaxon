import { chain } from "./locales.js"
import { pick } from "./plural.js"

export function createTranslator(catalogs, locale) {
  return (key, values = {}) => {
    const source = chain(locale).find((name) => Object.hasOwn(catalogs[name] ?? {}, key))
    if (!source) return key
    let message = catalogs[source][key]
    if (typeof message === "object") message = pick(message, values.count, source)
    return message.replace(/\{\{|\}\}|\{(\w+)\}/g, (match, name) => {
      if (!name) return match[0]
      if (!Object.hasOwn(values, name)) return match
      const value = values[name]
      return typeof value === "number" ? new Intl.NumberFormat(source).format(value) : String(value)
    })
  }
}
