export const missing = (catalogs, locale) => Object.keys(catalogs.en).filter((key) => !catalogs[locale]?.[key])
