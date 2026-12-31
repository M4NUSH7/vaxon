export function createEmitter() {
  const names = {}
  const list = (name) => (names[name] ??= [])
  const off = (name, fn) => {
    const at = list(name).indexOf(fn)
    list(name).splice(at, 1)
  }
  const on = (name, fn) => {
    list(name).push(fn)
    return () => off(name, fn)
  }
  return {
    on,
    off,
    once(name, fn) {
      const wrapper = (value) => {
        fn(value)
        off(name, wrapper)
      }
      return on(name, wrapper)
    },
    emit(name, value) {
      for (const fn of list(name)) fn(value)
    },
    count: (name) => list(name).length,
  }
}
