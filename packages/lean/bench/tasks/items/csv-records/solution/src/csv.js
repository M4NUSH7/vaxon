const token = /("(?:[^"]|"")*"|(?!")[^,\r\n]*)(,|\r\n|\n|$)/y

export function parse(input) {
  const text = input.replace(/^\uFEFF/, "")
  const records = []
  let record = []
  token.lastIndex = 0
  while (token.lastIndex < text.length || record.length) {
    const match = token.exec(text)
    if (!match) throw new SyntaxError("bad quoted field, or a line break that is not one")
    const [, raw, end] = match
    record.push(raw.startsWith('"') ? raw.slice(1, -1).replaceAll('""', '"') : raw)
    if (end === ",") continue
    records.push(record)
    record = []
  }
  return records
}
