export * as LeanMemoryWeigh from "./weigh.js"

import type { Ask, Fact, Proposal, Question } from "../../services.js"
import { RANK } from "./check.js"
import { LeanMemoryWords } from "./words.js"

type Weights = ReadonlyMap<string, number>

const SOURCE = {
  user: "the user's own words",
  check: "a passed check",
  script: "commits and checks",
  writer: "a model that read the log",
}
/** From this weight on, something counts as likely. */
const YES = 0.5
/** Weights this close do not decide between two facts. */
const CLOSE = 0.15
const MAX_PAIRS = 20

const describe = (fact: Fact | Proposal) => ({
  text: fact.text,
  why: fact.why,
  category: fact.category,
  source: SOURCE[fact.trust],
  since: new Date(fact.validFrom).toISOString(),
})
const numbered = (facts: readonly Fact[]) => facts.map((fact, index) => ({ number: index + 1, ...describe(fact) }))

const pair = (left: Fact, right: Fact) => `${left.id}|${right.id}`

/** The pairs that are asked about, those that share most words first. */
const pairs = (facts: readonly Fact[]) =>
  facts
    .flatMap((left, i) =>
      facts.slice(i + 1).map((right, j) => ({
        value: pair(left, right),
        text: `Facts ${i + 1} and ${i + j + 2} contradict each other.`,
        shared: LeanMemoryWords.overlap(left.text, right.text),
      })),
    )
    .toSorted((a, b) => b.shared - a.shared)
    .slice(0, MAX_PAIRS)
    .map(({ value, text }): Question => ({ value, text }))

export const readAsk = (request: string, facts: readonly Fact[], max: number) =>
  ({
    question: "Which facts apply here, and which of two that contradict each other is current?",
    questionSet: "memory_read/1",
    input: { request, facts: numbered(facts) },
    questions: [
      ...facts.map((fact, index) => ({
        value: fact.id,
        text: `Fact ${index + 1} helps with the request and is still current.`,
      })),
      ...pairs(facts),
    ],
    rule: {
      name: "own words by date, then source, then weight; both when close",
      choose: (weights) =>
        read(facts, weights, max)
          .facts.map((fact) => fact.id)
          .join(",") || "none",
    },
  }) satisfies Partial<Ask>

export interface Found {
  readonly facts: readonly Fact[]
  readonly conflicting: readonly (readonly [string, string])[]
}

const newer = (left: Fact, right: Fact) => left.validFrom - right.validFrom || left.createdAt - right.createdAt

/** Above 0 when the left fact counts more. Two of the user's own go by date, whatever the weights say. */
const compare = (left: Fact, right: Fact, weight: (fact: Fact) => number) =>
  RANK[left.trust] - RANK[right.trust] || (left.trust === "user" ? newer(left, right) : weight(left) - weight(right))

// [SOT:policy:fact-choice] which of the found facts are returned, and which two are shown as contradicting
export function read(facts: readonly Fact[], weights: Weights, max: number, yes = YES, close = CLOSE): Found {
  const weight = (fact: Fact) => weights.get(fact.id) ?? 0
  const contradict = (left: Fact, right: Fact) =>
    Math.max(weights.get(pair(left, right)) ?? 0, weights.get(pair(right, left)) ?? 0) >= yes
  const kept = new Map<Fact, number>()
  const conflicts: (readonly [Fact, Fact])[] = []
  for (const fact of facts.toSorted((left, right) => compare(right, left, weight))) {
    const against = [...kept.keys()].filter((other) => contradict(other, fact))
    const open = against.filter((other) => undecided(other, fact, weight, close))
    // Whoever stays answers for the other one too, so that the request does not lose the subject.
    const shared = Math.max(weight(fact), ...against.map((other) => kept.get(other) ?? 0))
    for (const other of against) kept.set(other, shared)
    if (open.length < against.length) continue
    kept.set(fact, shared)
    conflicts.push(...open.map((other) => [other, fact] as const))
  }
  const chosen = [...kept]
    .filter(([, value]) => value >= yes)
    .toSorted((left, right) => right[1] - left[1])
    .slice(0, max)
    .map(([fact]) => fact)
  return {
    facts: chosen,
    // A pair stays marked when only one of the two found room.
    conflicting: conflicts
      .filter((both) => both.some((fact) => chosen.includes(fact)))
      .map(([left, right]) => [left.id, right.id] as const),
  }
}

/** `strong` counts more than `weak`, but not enough to hide it. */
function undecided(strong: Fact, weak: Fact, weight: (fact: Fact) => number, close: number) {
  // The user says what should be, a later check shows what is.
  if (strong.trust === "user" && weak.trust === "check") return newer(weak, strong) > 0
  return strong.trust === weak.trust && strong.trust !== "user" && weight(strong) - weight(weak) <= close + 1e-9
}

const NEW = "new"

export const writeAsk = (proposal: Proposal, facts: readonly Fact[]) =>
  ({
    question: "Is the proposed fact new, a repeat or a replacement?",
    questionSet: "memory_write/1",
    input: { proposed: { ...describe(proposal), quote: proposal.quote }, facts: numbered(facts) },
    questions: [
      { value: NEW, text: "The proposed fact is about something that none of the facts covers." },
      ...facts.flatMap((fact, index) => [
        { value: `repeat:${fact.id}`, text: `The proposed fact says the same as fact ${index + 1}.` },
        { value: `replace:${fact.id}`, text: `The proposed fact makes fact ${index + 1} out of date or wrong.` },
      ]),
    ],
    rule: {
      name: "highest weight; new when nothing else is likely",
      choose: (weights) =>
        [...weights].reduce(
          (best, item) => (item[1] >= YES && item[1] > best[1] ? item : best),
          [NEW, weights.get(NEW) ?? 0] as const,
        )[0],
    },
  }) satisfies Partial<Ask>

export function answer(chosen: string) {
  const [kind, id] = chosen.split(":")
  return id && (kind === "repeat" || kind === "replace") ? { kind, id } : undefined
}

/** A weaker source never ends a fact of a stronger one, and an older statement never ends a newer one or a newer passed check. */
export const mayReplace = (proposal: Proposal, old: Fact) =>
  RANK[proposal.trust] > RANK[old.trust]
    ? !(proposal.trust === "user" && old.trust === "check" && proposal.validFrom < old.validFrom)
    : proposal.trust === old.trust && proposal.validFrom >= old.validFrom
