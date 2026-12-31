export function run(store, args, now) {
  const [command, ...rest] = args
  if (command === "add") return `added ${store.add(rest.join(" "))}`
  if (command === "list")
    return store
      .list({ archived: rest.includes("--archived") })
      .map((note) => `${note.id} ${note.text}`)
      .join("\n")
  if (command === "archive") {
    store.archive(Number(rest[0]), now)
    return `archived ${rest[0]}`
  }
  if (command === "restore") {
    store.restore(Number(rest[0]))
    return `restored ${rest[0]}`
  }
  return "unknown command"
}
