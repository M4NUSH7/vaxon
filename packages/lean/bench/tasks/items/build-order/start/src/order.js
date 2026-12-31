export function buildOrder(targets, graph) {
  const order = []
  const visit = (name) => {
    for (const dependency of graph[name]) visit(dependency)
    if (!order.includes(name)) order.push(name)
  }
  targets.forEach(visit)
  return order
}
