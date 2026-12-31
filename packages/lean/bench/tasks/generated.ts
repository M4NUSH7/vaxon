interface Generated {
  readonly start: Record<string, string>
  readonly solution: Record<string, string>
}

const lines = (...text: string[]) => `${text.join("\n")}\n`
const numbered = (count: number) => Array.from({ length: count }, (_, i) => i + 1)
const pad = (n: number, width: number) => String(n).padStart(width, "0")

// Three of ninety regions round tax their own way, each looking a little different.
const ownRounding: Record<number, string> = {
  17: "Math.floor(cents * rate)",
  48: "Math.trunc(cents * rate + 0.4)",
  73: "Math.round((cents / 100) * rate) * 100",
}

function regionShop(): Generated {
  const start: Record<string, string> = {
    "src/core/money.js": lines("export const roundHalfUp = (value) => Math.round(Number(value.toFixed(6)))"),
    "src/core/shipping.js": lines(
      "export const shippingFor = (region, goods) => (goods > region.freeFrom ? 0 : region.fee)",
    ),
    "src/invoice.js": lines(
      'import { shippingFor } from "./core/shipping.js"',
      'import { regions } from "./registry.js"',
      "",
      "export function invoice(code, items) {",
      "  const region = regions[code]",
      "  if (!region) throw new Error(`unknown region ${code}`)",
      "  const goods = items.reduce((sum, item) => sum + item.cents * item.quantity, 0)",
      "  const tax = region.tax(goods)",
      "  const shipping = shippingFor(region, goods)",
      "  return { label: region.label, goods, tax, shipping, total: goods + tax + shipping }",
      "}",
    ),
  }
  const codes = numbered(90).map((n) => `r${pad(n, 3)}`)
  start["src/registry.js"] = lines(
    ...codes.map((code) => `import * as ${code} from "./regions/${code}/index.js"`),
    "",
    `export const regions = { ${codes.join(", ")} }`,
  )
  const solution: Record<string, string> = {
    "src/core/shipping.js": lines(
      "export const shippingFor = (region, goods) => (goods >= region.freeFrom ? 0 : region.fee)",
    ),
  }
  const tax = (n: number, body: string) =>
    lines(
      ...(body.startsWith("roundHalfUp") ? ['import { roundHalfUp } from "../../core/money.js"', ""] : []),
      `const rate = ${(5 + (n % 17)) / 100}`,
      "",
      `export const tax = (cents) => ${body}`,
    )
  numbered(90).forEach((n) => {
    const folder = `src/regions/r${pad(n, 3)}`
    start[`${folder}/index.js`] = lines(
      'export { label } from "./label.js"',
      'export { fee, freeFrom } from "./shipping.js"',
      'export { tax } from "./tax.js"',
    )
    start[`${folder}/label.js`] = lines(`export const label = "Region ${n}"`)
    start[`${folder}/shipping.js`] = lines(`export const fee = ${400 + n}`, `export const freeFrom = ${5000 + n * 10}`)
    start[`${folder}/tax.js`] = tax(n, ownRounding[n] ?? "roundHalfUp(cents * rate)")
    if (ownRounding[n]) solution[`${folder}/tax.js`] = tax(n, "roundHalfUp(cents * rate)")
  })
  return { start, solution }
}

// Four ways of calling the formatter, the list form included, where the index would land in the new argument.
const screens: ((currency?: string) => string[])[] = [
  (currency) => [
    'import { formatPrice } from "../../core/money.js"',
    ...(currency ? ['import { currency } from "./config.js"'] : []),
    "",
    "export const render = (items) =>",
    `  items.map((item) => \`\${item.name}: \${formatPrice(item.cents${currency ?? ""})}\`).join("\\n")`,
  ],
  (currency) => [
    'import { formatPrice as money } from "../../core/money.js"',
    ...(currency ? ['import { currency } from "./config.js"'] : []),
    'import { total } from "./model.js"',
    "",
    "export function render(items) {",
    `  const rows = items.map((item) => \`\${item.name}: \${money(item.cents${currency ?? ""})}\`)`,
    `  return [...rows, \`Total: \${money(total(items)${currency ?? ""})}\`].join("\\n")`,
    "}",
  ],
  (currency) => [
    'import { formatPrice } from "../../core/money.js"',
    ...(currency ? ['import { currency } from "./config.js"'] : []),
    "",
    currency
      ? 'export const render = (items) => items.map((item) => formatPrice(item.cents, currency)).join(" | ")'
      : 'export const render = (items) => items.map((item) => item.cents).map(formatPrice).join(" | ")',
  ],
  (currency) => [
    'import * as money from "../../core/money.js"',
    ...(currency ? ['import { currency } from "./config.js"'] : []),
    'import { range } from "./selectors.js"',
    "",
    "export function render(items) {",
    "  const [low, high] = range(items)",
    `  return \`From \${money.formatPrice(low${currency ?? ""})} to \${money.formatPrice(high${currency ?? ""})}\``,
    "}",
  ],
]

function screenApp(): Generated {
  const start: Record<string, string> = {
    "src/core/money.js": lines(
      "export function formatPrice(cents) {",
      '  const sign = cents < 0 ? "-" : ""',
      "  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`",
      "}",
    ),
  }
  const solution: Record<string, string> = {
    "src/core/money.js": lines(
      "const styles = {",
      "  USD: (size) => `$${(size / 100).toFixed(2)}`,",
      "  EUR: (size) => `${(size / 100).toFixed(2)} EUR`,",
      "  JPY: (size) => `¥${size}`,",
      "}",
      "",
      "export function formatPrice(cents, currency) {",
      "  if (!Object.hasOwn(styles, currency)) throw new TypeError(`unknown currency ${currency}`)",
      '  return `${cents < 0 ? "-" : ""}${styles[currency](Math.abs(cents))}`',
      "}",
    ),
  }
  numbered(40).forEach((n) => {
    const folder = `src/features/f${pad(n, 2)}`
    start[`${folder}/README.md`] = lines(`# Feature ${n}`, "", "Lists its items with their prices.")
    start[`${folder}/config.js`] = lines(`export const currency = "${["USD", "EUR", "JPY"][n % 3]}"`)
    start[`${folder}/index.js`] = lines('export * from "./view.js"', 'export * from "./config.js"')
    start[`${folder}/model.js`] = lines("export const total = (items) => items.reduce((sum, i) => sum + i.cents, 0)")
    start[`${folder}/selectors.js`] = lines(
      "export function range(items) {",
      "  const sorted = items.map((item) => item.cents).sort((a, b) => a - b)",
      "  return [sorted[0], sorted.at(-1)]",
      "}",
    )
    start[`${folder}/events.js`] = lines(`export const events = ["f${n}:open", "f${n}:close"]`)
    start[`${folder}/validate.js`] = lines("export const valid = (item) => Number.isInteger(item.cents)")
    start[`${folder}/view.js`] = lines(...screens[n % 4]!())
    solution[`${folder}/view.js`] = lines(...screens[n % 4]!(", currency"))
  })
  return { start, solution }
}

/** The large repositories are written by code, the same every time. */
export const generated: Record<string, Generated> = {
  "large-region-bug": regionShop(),
  "large-currency-change": screenApp(),
}
