export const own = (locale) => [...new Set([locale, locale.split("-")[0]])]

export const chain = (locale) => [...new Set([...own(locale), "en"])]
