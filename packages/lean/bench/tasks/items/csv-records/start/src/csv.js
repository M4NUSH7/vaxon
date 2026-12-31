export function parse(text) {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(",").map((field) => field.replace(/^"|"$/g, "")))
}
