export function evaluate(text, variables = {}) {
  const tokens = []
  const pattern = /\s*(?:(\d+(?:\.\d+)?|[A-Za-z_]\w*|[-+*/^()])|$)/y
  while (pattern.lastIndex < text.length) {
    const match = pattern.exec(text)
    if (!match) throw new SyntaxError("unexpected text")
    if (match[1]) tokens.push(match[1])
  }
  let at = 0
  const take = (token) => tokens[at] === token && ++at > 0
  const atom = () => {
    const token = tokens[at++]
    if (token === "(") {
      const inner = sum()
      if (!take(")")) throw new SyntaxError("bracket not closed")
      return inner
    }
    if (/^\d/.test(token ?? "")) return Number(token)
    if (!/^[A-Za-z_]/.test(token ?? "")) throw new SyntaxError("value expected")
    if (!Object.hasOwn(variables, token)) throw new ReferenceError(token)
    return variables[token]
  }
  const power = () => {
    const base = atom()
    return take("^") ? base ** unary() : base
  }
  const unary = () => (take("-") ? -unary() : power())
  const product = () => {
    let left = unary()
    for (;;) {
      if (take("*")) left *= unary()
      else if (take("/")) {
        const right = unary()
        if (right === 0) throw new RangeError("division by zero")
        left /= right
      } else return left
    }
  }
  const sum = () => {
    let left = product()
    for (;;) {
      if (take("+")) left += product()
      else if (take("-")) left -= product()
      else return left
    }
  }
  const result = sum()
  if (at < tokens.length) throw new SyntaxError("unexpected text")
  return result
}
