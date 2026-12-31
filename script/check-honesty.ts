#!/usr/bin/env bun
// Refuses the ways a red run gets turned green: retries, wider test limits, swallowed failures, focused tests and tests
// that return before checking anything. Hits that already exist are listed in script/honesty-allowed.json.
// Usage: bun script/check-honesty.ts [--root=<dir>] [--list]
import path from "node:path"
import ts from "typescript"

export type Hit = { rule: string; file: string; at: string; value?: string; line: number }
export type Allowed = { rule: string; file: string; at: string; value?: string; reason: string }

const FIX: Record<string, string> = {
  "retry-flag": "remove the flag and fix what makes the test fail",
  "retry-option": "remove the retry option and fix what makes the test fail",
  "swallow-failure": "remove `|| true` so a failing command stays red",
  "continue-on-error": "remove continue-on-error so a failing step stays red",
  "pass-with-no-tests": "remove the flag, a run that finds no test must be red",
  only: "remove .only, it hides every other test in the file",
  failing: "remove .failing and repair the test, it counts a known failure as passed",
  timeout: "keep the recorded limit: wait for the event or state instead of a longer time",
  "early-return": "fail when the tool is missing, or declare the skip with test.skipIf",
}

// The list may only shrink, so a hit is matched by what it is and where, never by its line number.
const key = (item: Omit<Allowed, "reason">) => JSON.stringify([item.rule, item.file, item.at, item.value ?? ""])

const TEXT_RULES: [rule: string, pattern: RegExp, kinds: string[]][] = [
  ["retry-flag", /--retry(?![\w-])(?:[= ]\d+)?/, ["package", "workflow", "script", "test"]],
  ["pass-with-no-tests", /--pass-?[Ww]ith-?[Nn]o-?[Tt]ests/, ["package", "workflow", "script", "test"]],
  ["swallow-failure", /\|\|\s*(?:true\b|:(?=\s|$)|exit 0\b)/, ["package", "workflow"]],
  ["continue-on-error", /continue-on-error\s*:(?!\s*false\b)/, ["workflow"]],
  ["timeout", /--timeout[= ]\s*\d+/, ["package", "workflow", "script", "test"]],
]

function kindOf(file: string) {
  if (/(^|\/)package\.json$/.test(file)) return "package"
  if (/^\.github\/.*\.ya?ml$/.test(file)) return "workflow"
  if (/(^|\/)bunfig\.toml$/.test(file)) return "bunfig"
  if (/(^|\/)fixtures?\/.*\.(json|txt|md)$/.test(file)) return
  if (/[._](test|spec)\.[cm]?[jt]sx?$|(^|\/)test\/.*\.[cm]?[jt]sx?$/.test(file)) return "test"
  if (/(^|\/)script\/.*\.ts$/.test(file) && file !== "script/check-honesty.ts") return "script"
}

function textHits(file: string, kind: string, text: string): Hit[] {
  const scripts: [string, string][] =
    kind === "package" ? Object.entries((JSON.parse(text) as { scripts?: Record<string, string> }).scripts ?? {}) : []
  const lines = text.split(/\r?\n/)
  const places =
    kind === "package"
      ? scripts.map(([name, value]) => ({
          text: value,
          at: `scripts.${name}`,
          line: lines.findIndex((line) => line.trimStart().startsWith(`${JSON.stringify(name)}:`)) + 1,
        }))
      : lines.map((line, index) => ({ text: line, at: line.trim(), line: index + 1 }))
  return places
    .filter((place) => !/^\s*(\/\/|#|\*)/.test(place.text))
    .flatMap((place) =>
      TEXT_RULES.flatMap(([rule, pattern, kinds]) => {
        const match = kinds.includes(kind) ? pattern.exec(place.text) : null
        return match ? [{ rule, file, at: place.at, value: match[0].trim(), line: place.line }] : []
      }),
    )
}

// Read as TOML, because a key can be quoted, dotted or inside an inline table.
function bunfigHits(file: string, text: string): Hit[] {
  const lines = text.split(/\r?\n/)
  const visit = (value: unknown, parents: string[]): Hit[] =>
    Object.entries(value && typeof value === "object" && !Array.isArray(value) ? value : {}).flatMap(([name, item]) => {
      const at = [...parents, name].join(".")
      const rule = name === "retry" ? "retry-option" : name === "timeout" ? "timeout" : undefined
      if (!rule) return visit(item, [...parents, name])
      const line = lines.findIndex((entry) => !/^\s*#/.test(entry) && new RegExp(`\\b${name}\\b`).test(entry)) + 1
      return [{ rule, file, at, value: String(item), line }]
    })
  return visit(Bun.TOML.parse(text), [])
}

const HOOKS = new Set(["beforeAll", "beforeEach", "afterAll", "afterEach"])
const flat = (node: ts.Node) => node.getText().replace(/\s+/g, " ")

// The name of a property, whether it is written plain or in quotes.
const nameOf = (node: ts.PropertyName | ts.BindingName) =>
  ts.isStringLiteralLike(node) || ts.isIdentifier(node)
    ? node.text
    : ts.isComputedPropertyName(node) && ts.isStringLiteralLike(node.expression)
      ? node.expression.text
      : node.getText()

// Members of a test function that turn a red run green.
const HIDING = ["only", "failing"]

// The names a chain starts from and passes through: `testEffect(x).live.only` gives testEffect, live, only.
function chain(node: ts.Expression): string[] {
  if (ts.isIdentifier(node)) return [node.text]
  if (ts.isPropertyAccessExpression(node)) return [...chain(node.expression), node.name.text]
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
    return [...chain(node.expression), node.argumentExpression.text]
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node))
    return chain(node.expression)
  if (ts.isCallExpression(node)) return chain(node.expression)
  return []
}

function codeHits(file: string, text: string): Hit[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const constants = new Map<string, string>()
  const objects = new Map<string, ts.ObjectLiteralExpression>()
  const locals = new Set(["test", "it", "describe"])
  const walk = (node: ts.Node, visit: (node: ts.Node) => void) => {
    visit(node)
    ts.forEachChild(node, (child) => walk(child, visit))
  }
  // Local wrappers such as `const posix = process.platform === "win32" ? test.skip : test`.
  walk(source, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      constants.set(node.name.text, flat(node.initializer))
      if (ts.isObjectLiteralExpression(node.initializer)) objects.set(node.name.text, node.initializer)
      const wrapper = ts.isFunctionLike(node.initializer) && /\b(test|it)(\.\w+)*\(/.test(flat(node.initializer))
      if (wrapper || /(^|[?:=(]\s*)(test|it)(\.\w+)*(\(.*\))?\s*($|:)|^testEffect\(/.test(flat(node.initializer)))
        locals.add(node.name.text)
    }
    if (ts.isFunctionDeclaration(node) && node.name && node.body && /\b(test|it)(\.\w+)*\(/.test(flat(node.body)))
      locals.add(node.name.text)
  })

  const isTest = (call: ts.CallExpression) => startsTest(chain(call.expression))
  const startsTest = (names: string[]) => {
    const root = names[0] ?? ""
    if (locals.has(root) || HOOKS.has(root) || root === "testEffect" || root === "recorded") return true
    if (/(^|[a-z])It$|^it[A-Z]|[a-z]Test$|^test[A-Z]/.test(root)) return true
    return names.slice(1).some((name) => name === "live" || name === "effect")
  }
  const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart()).line + 1
  const title = (call: ts.CallExpression) => {
    const first = call.arguments[0]
    if (first && ts.isStringLiteralLike(first)) return first.text
    if (first && ts.isTemplateExpression(first)) return flat(first).slice(1, -1)
    return flat(call.expression)
  }
  const limit = (node: ts.Expression): string | undefined => {
    if (ts.isStringLiteralLike(node) || ts.isObjectLiteralExpression(node)) return
    if (ts.isIdentifier(node)) {
      const bound = constants.get(node.text)
      if (bound && /\d/.test(bound)) return `${node.text} = ${bound}`
      return /timeout|_ms$/i.test(node.text) ? node.text : undefined
    }
    if (ts.isNumericLiteral(node) || ts.isBinaryExpression(node) || ts.isConditionalExpression(node))
      return /\d|timeout/i.test(flat(node)) ? flat(node) : undefined
    if (ts.isPropertyAccessExpression(node) || ts.isCallExpression(node))
      return /timeout/i.test(flat(node)) ? flat(node) : undefined
  }

  const hits: Hit[] = []
  const add = (rule: string, node: ts.Node, at: string, value?: string) =>
    hits.push({ rule, file, at, ...(value === undefined ? {} : { value }), line: line(node) })

  // The test a statement belongs to, looking through `Effect.gen` and `async` but not through other callbacks.
  const owner = (node: ts.Node): ts.CallExpression | undefined => {
    for (let current = node.parent; current; current = current.parent) {
      // A helper or an assigned handler is not the test; only a callback handed to a call leads up to it.
      if (ts.isFunctionLike(current) && !ts.isCallExpression(current.parent)) return
      // A return inside a loop ends a wait, it does not leave the test unchecked.
      if (ts.isIterationStatement(current, false)) return
      if (!ts.isCallExpression(current)) continue
      if (isTest(current))
        return /^(describe$|before|after)/.test(chain(current.expression)[0] ?? "") ? undefined : current
      if (!/^(Effect\.gen|withTmp|provide)/.test(flat(current.expression))) return
    }
  }

  walk(source, (node) => {
    if (ts.isReturnStatement(node) && !node.expression) {
      const branch = ts.isBlock(node.parent) ? node.parent : node
      const test = ts.isIfStatement(branch.parent) ? owner(branch.parent) : undefined
      // A return after an assertion only narrows a type; one before any assertion can pass without checking.
      const checked = test && /\b(expect|assert|waitFor)\w*[.(]/.test(text.slice(test.getStart(), node.getStart()))
      if (test && !checked) add("early-return", node, title(test), flat((branch.parent as ts.IfStatement).expression))
      return
    }
    // Recorded scenarios carry their test limit in the data: `{ id: "tool-loop", timeout: 30_000 }`.
    if (ts.isPropertyAssignment(node) && nameOf(node.name) === "timeout" && /\.recorded\.test\.ts$/.test(file)) {
      const id = node.parent.properties.find((item) => ts.isPropertyAssignment(item) && nameOf(item.name) === "id")
      if (id && ts.isPropertyAssignment(id))
        add("timeout", node, `scenario ${flat(id.initializer)}`, flat(node.initializer))
      return
    }
    // `const { only } = test`
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
      if (startsTest(chain(node.initializer)))
        for (const element of node.name.elements) {
          const name = nameOf(element.propertyName ?? element.name)
          if (HIDING.includes(name)) add(name, element, flat(node))
        }
      return
    }
    // `const focus = test.only`: a member that is handed on and not called here.
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const names = chain(node)
      const name = names.at(-1) ?? ""
      const used =
        ts.isPropertyAccessExpression(node.parent) ||
        ts.isElementAccessExpression(node.parent) ||
        (ts.isCallExpression(node.parent) && node.parent.expression === node)
      const assigned = ts.isBinaryExpression(node.parent) && node.parent.left === node
      if (HIDING.includes(name) && !used && !assigned && startsTest(names.slice(0, -1)))
        add(name, node, flat(node.parent))
      return
    }
    if (!ts.isCallExpression(node)) return
    if (flat(node.expression) === "setDefaultTimeout" || flat(node.expression) === "jest.setTimeout") {
      add(
        "timeout",
        node,
        flat(node.expression),
        node.arguments[0] && (limit(node.arguments[0]) ?? flat(node.arguments[0])),
      )
      return
    }
    if (!isTest(node)) return
    const names = chain(node.expression)
    // `it.only("x")` and `test.only.each(rows)("x")`, counted once at the call that names the test.
    const inner = ts.isCallExpression(node.expression) ? node.expression.expression : node.expression
    for (const name of HIDING) if (chain(inner).slice(1).includes(name)) add(name, node, title(node))
    const hook = HOOKS.has(names[0] ?? "")
    node.arguments.forEach((given, index) => {
      const argument = (index > 0 && ts.isIdentifier(given) && objects.get(given.text)) || given
      if (ts.isObjectLiteralExpression(argument)) {
        for (const property of argument.properties) {
          if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) continue
          const name = nameOf(property.name)
          if (name !== "retry" && name !== "timeout") continue
          const value = ts.isPropertyAssignment(property) ? flat(property.initializer) : name
          add(name === "retry" ? "retry-option" : "timeout", property, title(node), value)
        }
        return
      }
      if (index < (hook ? 1 : 2)) return
      const value = limit(argument)
      if (value !== undefined) add("timeout", argument, title(node), value)
    })
  })
  return hits
}

export async function scan(root: string) {
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root })
  if (!listed.success) throw new Error(`git ls-files failed in ${root}: ${listed.stderr.toString()}`)
  const files = listed.stdout.toString().split("\0").filter(Boolean).sort()
  const hits = await Promise.all(
    files.map(async (file) => {
      const kind = kindOf(file)
      const handle = Bun.file(path.join(root, file))
      if (!kind || !(await handle.exists())) return []
      const text = await handle.text()
      return [
        ...textHits(file, kind, text),
        ...(kind === "bunfig" ? bunfigHits(file, text) : []),
        ...(kind === "test" ? codeHits(file, text) : []),
      ]
    }),
  )
  return { hits: hits.flat(), scanned: files.filter((file) => kindOf(file)).length }
}

export function compare(hits: Hit[], allowed: Allowed[]) {
  const left = new Map<string, Allowed[]>()
  for (const entry of allowed) left.set(key(entry), [...(left.get(key(entry)) ?? []), entry])
  const added = hits.filter((hit) => !left.get(key(hit))?.pop())
  return {
    added,
    stale: [...left.values()].flat(),
    unexplained: allowed.filter((entry) => !entry.reason?.trim()),
  }
}

if (import.meta.main) {
  const root = path.resolve(
    process.argv.find((arg) => arg.startsWith("--root="))?.slice("--root=".length) ?? path.join(import.meta.dir, ".."),
  )
  const { hits, scanned } = await scan(root)
  if (process.argv.includes("--list")) {
    console.log(JSON.stringify(hits, null, 2))
    process.exit(0)
  }
  const file = Bun.file(path.join(root, "script/honesty-allowed.json"))
  const allowed = (await file.exists()) ? ((await file.json()) as Allowed[]) : []
  // The `lint:` entries belong to the lint in checks.ts, which compares them itself.
  const { added, stale, unexplained } = compare(
    hits,
    allowed.filter((entry) => !entry.rule.startsWith("lint:")),
  )
  const shown = (value?: string) => (value === undefined ? "" : ` (${value})`)
  for (const hit of added)
    console.error(`${hit.file}:${hit.line} ${hit.rule}: "${hit.at}"${shown(hit.value)}. Fix: ${FIX[hit.rule]}.`)
  for (const entry of stale)
    console.error(
      `script/honesty-allowed.json ${entry.rule}: "${entry.at}"${shown(entry.value)} is no longer in ${entry.file}. Fix: delete this entry.`,
    )
  for (const entry of unexplained)
    console.error(
      `script/honesty-allowed.json ${entry.rule}: ${entry.file} "${entry.at}" has no reason. Fix: give one.`,
    )
  if (scanned === 0) console.error(`check-honesty: no file to read in ${root}`)
  const problems = added.length + stale.length + unexplained.length + (scanned === 0 ? 1 : 0)
  console.log(`check-honesty: ${scanned} files, ${hits.length} hits, ${allowed.length} recorded, ${problems} problems`)
  process.exit(problems === 0 ? 0 : 1)
}
