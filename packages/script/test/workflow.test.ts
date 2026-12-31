import { expect, test } from "bun:test"
import path from "node:path"

// A deleted shard or a swallowed exit code would leave the public run green with less proven.
const file = path.join(import.meta.dir, "../../../.github/workflows/vaxon.yml")
const workflow = Bun.YAML.parse(await Bun.file(file).text()) as any
const include: { name: string; os: string; run: string }[] = workflow.jobs.run.strategy.matrix.include

const SYSTEMS = { linux: "ubuntu-24.04", windows: "windows-2025" }

test("the workflow has one job for the checks, every shard and one build per system", () => {
  const expected = Object.entries(SYSTEMS).flatMap(([name, os]) => {
    const count = include.filter((job) => job.name.startsWith(`tests ${name} `)).length
    expect(count).toBeGreaterThan(0)
    // The number of shards comes from the commands themselves, so a missing one cannot lower it.
    const total = Math.max(
      count,
      ...include.filter((job) => job.os === os).map((job) => Number(job.run.split("/")[2] ?? 0)),
    )
    return [
      ...Array.from({ length: total }, (_, index) => ({
        name: `tests ${name} ${index + 1}/${total}`,
        os,
        run: `bun script/test-all.ts --shard=${index + 1}/${total}`,
      })),
      { name: `build ${name}`, os, run: "bun script/gate.ts --only=build" },
    ]
  })
  const order = (jobs: typeof include) => jobs.toSorted((a, b) => a.name.localeCompare(b.name))
  expect(order(include)).toEqual(
    order([{ name: "checks", os: SYSTEMS.linux, run: "bun script/checks.ts" }, ...expected]),
  )
})

test("nothing in the workflow can skip a job or hide its exit code", () => {
  const { strategy, steps, ...job } = workflow.jobs.run
  expect(Object.keys(workflow.jobs)).toEqual(["run"])
  expect(Object.keys(strategy.matrix)).toEqual(["include"])
  expect(strategy["fail-fast"]).toBe(false)
  expect(job).toEqual({
    if: "${{ !github.event.repository.private }}",
    name: "${{ matrix.name }}",
    "runs-on": "${{ matrix.os }}",
    "timeout-minutes": 20,
  })
  const commands = steps.filter((step: any) => step.run && !step.name)
  expect(commands).toEqual([
    { run: "bun install --frozen-lockfile" },
    { run: "bun script/tools.ts --install" },
    { run: "${{ matrix.run }}" },
  ])
  expect(workflow.defaults).toEqual({ run: { shell: "bash" } })
  expect(workflow.permissions).toEqual({ contents: "read" })
  expect(workflow.on).toEqual({
    push: { branches: ["main", "ci/**"], tags: ["v*"] },
    pull_request: { branches: ["main"] },
    workflow_dispatch: null,
  })
})
