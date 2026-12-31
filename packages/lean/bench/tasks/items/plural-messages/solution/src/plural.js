export function pick(forms, count, locale) {
  if (count === 0 && forms.zero !== undefined) return forms.zero
  return forms[new Intl.PluralRules(locale).select(count)] ?? forms.other
}
