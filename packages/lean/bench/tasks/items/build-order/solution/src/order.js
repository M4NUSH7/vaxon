export function buildOrder(targets, graph) {
  const needs = new Map()
  const users = new Map()
  const queue = targets.map((name) => [name, "the targets"])
  while (queue.length) {
    const [name, from] = queue.pop()
    if (needs.has(name)) continue
    if (!Object.hasOwn(graph, name)) throw new Error(`unknown ${name}, needed by ${from}`)
    const list = [...new Set(graph[name])]
    needs.set(name, new Set(list))
    for (const dependency of list) {
      users.set(dependency, [...(users.get(dependency) ?? []), name])
      queue.push([dependency, name])
    }
  }
  const ready = [...needs].filter(([, list]) => !list.size).map(([name]) => name)
  ready.sort().reverse()
  const order = []
  while (ready.length) {
    const name = ready.pop()
    order.push(name)
    for (const user of users.get(name) ?? []) {
      const list = needs.get(user)
      list.delete(name)
      if (list.size) continue
      let at = ready.length
      while (at && ready[at - 1] < user) at--
      ready.splice(at, 0, user)
    }
  }
  if (order.length === needs.size) return order
  // Every name left still waits for another one left, so following them must come round.
  let name = [...needs].find(([, list]) => list.size)[0]
  const seen = new Map()
  while (!seen.has(name)) {
    seen.set(name, seen.size)
    name = needs.get(name).values().next().value
  }
  const loop = [...seen.keys()].slice(seen.get(name))
  const first = loop.indexOf(loop.toSorted()[0])
  throw Object.assign(new Error("dependency cycle"), { cycle: [...loop.slice(first), ...loop.slice(0, first)] })
}
