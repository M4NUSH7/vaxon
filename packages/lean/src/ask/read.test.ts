import { expect, test } from "bun:test"
import { Effect } from "effect"
import { LeanAskRead } from "./read"
import type { Passage, Weigh } from "./source"

const MARKER = "NEEDLE_MARKER"

const lines = (count: number, markerLine: number, markerText = "") =>
  Array.from({ length: count }, (_, i) => (i + 1 === markerLine ? markerText : `line ${i + 1} padding text`)).join("\n")

const passage = (text: string, ref = "docs/a.txt", firstLine = 1): Passage => ({ ref, firstLine, text })

const markerWeigh: Weigh = (_queries, blocks) =>
  Effect.succeed(blocks.map((block) => (block.text.includes(MARKER) ? 0.9 : 0.05)))

test("cut keeps line endings, overlap, ref and line numbers", () => {
  const head = Array.from({ length: 25 }, (_, i) => `line ${i + 1}\r\n`).join("")
  const text = `${head}line 26`
  const blocks = LeanAskRead.cut(passage(text, "a.txt", 10), 10, 3)
  expect(blocks.map((block) => block.firstLine)).toEqual([10, 17, 24, 31])
  for (const block of blocks) expect(block.ref).toBe("a.txt")
  for (const block of blocks) expect(text.includes(block.text)).toBe(true)
  expect(blocks[0].text.startsWith("line 1\r\n")).toBe(true)
  expect(blocks[0].text.endsWith("line 10\r\n")).toBe(true)
  expect(blocks[3].text.startsWith("line 22\r\n")).toBe(true)
  expect(blocks[3].text.endsWith("line 26")).toBe(true)
  expect(LeanAskRead.cut(passage(lines(100, 0))).map((block) => block.firstLine)).toEqual([1, 71])
})

test("finds one marker line in 20,000 lines", async () => {
  const markerLine = 12345
  const text = lines(20000, markerLine, `before ${MARKER} after`)
  const result = await Effect.runPromise(
    LeanAskRead.read({
      queries: ["where is needle"],
      passages: [passage(text, "docs/big.txt")],
      weigh: markerWeigh,
      sure: 0.8,
      unsure: 0.5,
      maxBlocks: 400,
    }),
  )
  expect(result.kind).toBe("sure")
  if (result.kind !== "sure") return
  expect(result.weight).toBeCloseTo(0.9)
  expect(text.includes(result.passage.text)).toBe(true)
  const offset = result.passage.text.split("\n").findIndex((line) => line.includes(MARKER))
  expect(offset).toBeGreaterThanOrEqual(0)
  expect(result.passage.firstLine + offset).toBe(markerLine)
})

test("finds the marker right on a cut", async () => {
  const markerLine = 81
  const text = lines(20000, markerLine, `the ${MARKER} line`)
  const result = await Effect.runPromise(
    LeanAskRead.read({
      queries: ["needle"],
      passages: [passage(text, "docs/big.txt")],
      weigh: markerWeigh,
      sure: 0.8,
      unsure: 0.5,
      maxBlocks: 400,
    }),
  )
  expect(result.kind).toBe("sure")
  if (result.kind !== "sure") return
  expect(text.includes(result.passage.text)).toBe(true)
  const offset = result.passage.text.split("\n").findIndex((line) => line.includes(MARKER))
  expect(offset).toBeGreaterThanOrEqual(0)
  expect(result.passage.firstLine + offset).toBe(markerLine)
})

test("not found when every block was weighed and no weight reaches unsure", async () => {
  const text = lines(1000, 0)
  const result = await Effect.runPromise(
    LeanAskRead.read({
      queries: ["needle"],
      passages: [passage(text)],
      weigh: markerWeigh,
      sure: 0.8,
      unsure: 0.5,
      maxBlocks: 100,
    }),
  )
  expect(result.kind).toBe("not_found")
  if (result.kind !== "not_found") return
  expect(result.searched.length).toBe(15)
  expect(result.notSearched).toEqual([])
  expect(result.searched[0]).toBe("docs/a.txt:1-80")
})

test("a failed batch is named not searched", async () => {
  const text = Array.from({ length: 1500 }, (_, i) =>
    i === 0 ? "FAIL_HERE first line" : `line ${i + 1} padding text`,
  ).join("\n")
  const sizes: number[] = []
  const weigh: Weigh = (_queries, blocks) => {
    sizes.push(blocks.length)
    return blocks.some((block) => block.text.includes("FAIL_HERE"))
      ? Effect.succeed(blocks.map((): number | undefined => undefined))
      : Effect.succeed(blocks.map(() => 0.05))
  }
  const result = await Effect.runPromise(
    LeanAskRead.read({
      queries: ["needle"],
      passages: [passage(text)],
      weigh,
      sure: 0.8,
      unsure: 0.5,
      maxBlocks: 100,
    }),
  )
  expect(sizes.every((size) => size <= 20)).toBe(true)
  expect(result.kind).toBe("not_found")
  if (result.kind !== "not_found") return
  expect(result.searched.length).toBe(2)
  expect(result.notSearched.length).toBe(20)
  expect(result.notSearched[0]).toBe("docs/a.txt:1-80")
})

test("weighs at most maxBlocks and names what is left out", async () => {
  const text = lines(1500, 1000, "the needle stands here")
  const sizes: number[] = []
  const weigh: Weigh = (_queries, blocks) => {
    sizes.push(blocks.length)
    return Effect.succeed(blocks.map(() => 0.05))
  }
  const result = await Effect.runPromise(
    LeanAskRead.read({
      queries: ["needle"],
      passages: [passage(text)],
      weigh,
      sure: 0.8,
      unsure: 0.5,
      maxBlocks: 1,
    }),
  )
  expect(sizes[0]).toBe(1)
  expect(result.kind).toBe("not_found")
  if (result.kind !== "not_found") return
  expect(result.searched).toEqual(["docs/a.txt:981-1060"])
  expect(result.notSearched.length).toBe(21)
  expect(new Set(result.notSearched).size).toBe(21)
})

test("sure 0.8 to 0.95 turns the same answer with weight 0.9 from sure to unsure", async () => {
  const text = lines(200, 50, `the ${MARKER} stands`)
  const input = {
    queries: ["needle"],
    passages: [passage(text)],
    weigh: markerWeigh,
    unsure: 0.5,
    maxBlocks: 50,
  }
  const sure = await Effect.runPromise(LeanAskRead.read({ ...input, sure: 0.8 }))
  expect(sure.kind).toBe("sure")
  const unsure = await Effect.runPromise(LeanAskRead.read({ ...input, sure: 0.95 }))
  expect(unsure.kind).toBe("unsure")
  if (unsure.kind !== "unsure") return
  expect(unsure.candidates.length).toBeLessThanOrEqual(3)
  expect(unsure.candidates[0].weight).toBeCloseTo(0.9)
  expect(unsure.candidates[0].passage.text.includes(MARKER)).toBe(true)
})

test("an empty text is not found without weighing", async () => {
  let called = 0
  const weigh: Weigh = () => {
    called++
    return Effect.succeed([])
  }
  const result = await Effect.runPromise(
    LeanAskRead.read({
      queries: ["needle"],
      passages: [passage("", "empty")],
      weigh,
      sure: 0.8,
      unsure: 0.5,
      maxBlocks: 10,
    }),
  )
  expect(result).toEqual({ kind: "not_found", searched: [], notSearched: [] })
  expect(called).toBe(0)
})

test("one very long line is read whole", async () => {
  const text = `${"x".repeat(50000)} ${MARKER} ${"y".repeat(50000)}`
  const result = await Effect.runPromise(
    LeanAskRead.read({
      queries: ["needle"],
      passages: [passage(text, "docs/long.txt", 7)],
      weigh: markerWeigh,
      sure: 0.8,
      unsure: 0.5,
      maxBlocks: 10,
    }),
  )
  expect(result.kind).toBe("sure")
  if (result.kind !== "sure") return
  expect(result.passage.text).toBe(text)
  expect(result.passage.firstLine).toBe(7)
})

test("no block weighed at all returns not_weighed with the most word hits", async () => {
  const text = lines(300, 150, "the needle stands here")
  const weigh: Weigh = (_queries, blocks) => Effect.succeed(blocks.map((): number | undefined => undefined))
  const result = await Effect.runPromise(
    LeanAskRead.read({
      queries: ["needle"],
      passages: [passage(text)],
      weigh,
      sure: 0.8,
      unsure: 0.5,
      maxBlocks: 10,
    }),
  )
  expect(result.kind).toBe("not_weighed")
  if (result.kind !== "not_weighed") return
  expect(result.candidates.length).toBeLessThanOrEqual(3)
  expect(result.candidates[0].passage.text.includes("needle")).toBe(true)
  expect("weight" in result.candidates[0]).toBe(false)
})
