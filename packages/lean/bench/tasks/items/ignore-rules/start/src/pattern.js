export function compile(line) {
  return new RegExp(line.replaceAll("*", ".*").replaceAll("?", "."))
}
