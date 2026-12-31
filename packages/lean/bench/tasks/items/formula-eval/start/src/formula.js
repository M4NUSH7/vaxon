export function evaluate(text, variables = {}) {
  const tokens = text.match(/\d+|\w+|[-+*/^()]/g) ?? []
  let at = 0
  const value = () => {
    const token = tokens[at++]
    if (token === "(") {
      const inner = sum()
      at++
      return inner
    }
    if (token === "-") return -value()
    return /\d/.test(token) ? Number(token) : variables[token]
  }
  const product = () => {
    let left = value()
    while (tokens[at] === "*" || tokens[at] === "/" || tokens[at] === "^") {
      const op = tokens[at++]
      const right = value()
      left = op === "*" ? left * right : op === "/" ? left / right : left ** right
    }
    return left
  }
  const sum = () => {
    let left = product()
    while (tokens[at] === "+" || tokens[at] === "-") {
      left = tokens[at++] === "+" ? left + product() : left - product()
    }
    return left
  }
  return sum()
}
