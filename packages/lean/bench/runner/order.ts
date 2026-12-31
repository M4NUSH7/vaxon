export * as LeanBenchOrder from "./order.js"

import type { Arm } from "./arms.js"
import type { Task } from "./index.js"

export interface Job {
  readonly task: Task
  readonly arm: Arm
  /** Which repetition of this task in this arm, from 1. */
  readonly run: number
}

/** Every task in every arm `runs` times, mixed. The same seed gives the same order. */
export function order(tasks: readonly Task[], arms: readonly Arm[], runs: number, seed: number): Job[] {
  const jobs = tasks.flatMap((task) =>
    arms.flatMap((arm) => Array.from({ length: runs }, (_, index) => ({ task, arm, run: index + 1 }))),
  )
  const next = random(seed)
  for (let last = jobs.length - 1; last > 0; last--) {
    const pick = Math.floor(next() * (last + 1))
    ;[jobs[last], jobs[pick]] = [jobs[pick]!, jobs[last]!]
  }
  return jobs
}

/** The mulberry32 generator: numbers from 0 up to 1. */
function random(seed: number) {
  const state = { value: seed >>> 0 }
  return () => {
    state.value = (state.value + 0x6d2b79f5) >>> 0
    const first = Math.imul(state.value ^ (state.value >>> 15), state.value | 1)
    const second = first ^ (first + Math.imul(first ^ (first >>> 7), first | 61))
    return ((second ^ (second >>> 14)) >>> 0) / 4294967296
  }
}
