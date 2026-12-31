import { own } from "./locales.js"

export const missing = (catalogs, locale) =>
  Object.keys(catalogs.en)
    .filter((key) => !own(locale).some((name) => Object.hasOwn(catalogs[name] ?? {}, key)))
    .sort()
