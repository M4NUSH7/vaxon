import { pick } from "./plural.js"

export function createTranslator(catalogs, locale) {
  return (key, values = {}) => {
    let message = (catalogs[locale] ?? catalogs.en)[key] ?? ""
    if (typeof message === "object") message = pick(message, values.count)
    for (const [name, value] of Object.entries(values)) message = message.replace(`{${name}}`, value)
    return message
  }
}
