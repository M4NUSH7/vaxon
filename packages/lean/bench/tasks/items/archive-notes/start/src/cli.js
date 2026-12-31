export function run(store, args) {
  const [command, ...rest] = args
  if (command === "add") return `added ${store.add(rest.join(" "))}`
  if (command === "list") return store.list().map((note) => `${note.id} ${note.text}`).join("\n")
  return "unknown command"
}
