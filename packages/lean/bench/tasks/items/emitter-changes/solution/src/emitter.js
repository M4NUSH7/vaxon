export function createEmitter() {
  const names = new Map()
  const list = (name) => names.get(name) ?? []
  const remove = (name, entry) => names.set(name, list(name).filter((other) => other !== entry))
  const add = (name, fn, once) => {
    const entry = { fn, once, used: false }
    names.set(name, [...list(name), entry])
    return () => void remove(name, entry)
  }
  return {
    on: (name, fn) => add(name, fn, false),
    once: (name, fn) => add(name, fn, true),
    off(name, fn) {
      const entry = list(name).findLast((other) => other.fn === fn)
      if (entry) remove(name, entry)
    },
    emit(name, value) {
      const errors = []
      for (const entry of list(name)) {
        if (entry.once) {
          if (entry.used) continue
          entry.used = true
          remove(name, entry)
        }
        try {
          entry.fn(value)
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length === 1) throw errors[0]
      if (errors.length) throw new AggregateError(errors)
    },
    count: (name) => list(name).length,
  }
}
