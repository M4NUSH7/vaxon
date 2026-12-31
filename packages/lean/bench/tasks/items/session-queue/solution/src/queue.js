import { backoff } from "./backoff.js"

export function createQueue({ now, leaseMs = 30_000 }, saved) {
  const jobs = new Map(saved?.jobs.map((job) => [job.id, job]))
  let next = saved?.next ?? 1
  const holder = (key) => [...jobs.values()].find((job) => key !== undefined && job.key === key && job.state !== "dead")
  const failed = (job, reason, wait) => {
    job.reason = reason
    if (job.failures + 1 >= job.attempts) {
      job.failures++
      job.state = "dead"
      return
    }
    job.failures++
    job.state = "waiting"
    job.ready = wait ? now() + backoff(job.failures) : now()
  }
  const expire = () => {
    for (const job of jobs.values())
      if (job.state === "taken" && now() >= job.until) failed(job, "lease expired", false)
  }
  const taken = (id) => {
    expire()
    const job = jobs.get(id)
    if (job?.state !== "taken") throw new Error(`job ${id} is not taken`)
    return job
  }
  return {
    add(payload, { priority = 0, delayMs = 0, attempts = 3, key, group } = {}) {
      expire()
      const first = holder(key)
      if (first) return first.id
      const job = { id: next++, payload, priority, attempts, key, group, failures: 0, state: "waiting" }
      jobs.set(job.id, { ...job, ready: now() + delayMs })
      return job.id
    },
    take() {
      expire()
      const all = [...jobs.values()]
      const busy = new Set(all.filter((job) => job.state === "taken" && job.group !== undefined).map((job) => job.group))
      const job = all
        .filter((job) => job.state === "waiting" && job.ready <= now() && !busy.has(job.group))
        .sort((a, b) => b.priority - a.priority || a.id - b.id)[0]
      if (!job) return undefined
      job.state = "taken"
      job.until = now() + leaseMs
      return { id: job.id, payload: job.payload, attempt: job.failures + 1 }
    },
    ack(id) {
      jobs.delete(taken(id).id)
    },
    fail(id, reason) {
      failed(taken(id), reason, true)
    },
    dead() {
      expire()
      return [...jobs.values()]
        .filter((job) => job.state === "dead")
        .map(({ id, payload, reason }) => ({ id, payload, reason }))
    },
    revive(id) {
      expire()
      const job = jobs.get(id)
      if (job?.state !== "dead" || holder(job.key)) throw new Error(`cannot revive ${id}`)
      Object.assign(job, { state: "waiting", failures: 0, ready: now() })
    },
    stats() {
      expire()
      const count = { waiting: 0, delayed: 0, taken: 0, dead: 0 }
      for (const job of jobs.values()) count[job.state === "waiting" && job.ready > now() ? "delayed" : job.state]++
      return count
    },
    state: () => structuredClone({ next, jobs: [...jobs.values()] }),
  }
}
