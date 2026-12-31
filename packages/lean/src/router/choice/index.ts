export * as LeanChoice from "./index.js"

import type { Register } from "../../lean.js"
import type { Option } from "../../lines.js"
import type { Candidate, Choice, ChoiceInput } from "../../services.js"

/** Version of this rule, to tell apart choices that were stored under different ones. */
export const RULE = "expected-cost-1"

const RISK = "work with a high risk goes to the strong model"
const SPENT = "the budget of the project is spent"
const DENIED = "it is on the deny list"

const money = (value: number) => `$${value.toFixed(4)}`
const percent = (value: number) => `${Math.round(value * 100)}%`
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

// A list entry names a provider, a model with all its efforts, or one model at one effort.
const names = (name: string) => [name, name.split("#")[0]]
const denied = (input: ChoiceInput, name: string) =>
  [...names(name), name.split("/")[0]].some((entry) => input.deny.includes(entry))
const allowed = (input: ChoiceInput, name: string) =>
  !input.allowed || names(name).some((entry) => input.allowed!.includes(entry))

// What another model than the running one costs on top: the conversation is written into its cache again.
const rewrite = (input: ChoiceInput, name: string) =>
  input.running && input.running.model !== name
    ? (input.candidates.find((model) => model.name === name)?.switchUsd ?? input.running.switchUsd)
    : 0

/** Price of one try for the ranking; a subscription costs more the fuller its allowance is. */
const price = (input: ChoiceInput, model: Candidate) => {
  if (model.allowanceUsed === undefined)
    return model.costUsd === undefined ? undefined : model.costUsd + rewrite(input, model.name)
  if (model.listUsd === undefined) return undefined
  return (model.costUsd ?? 0) + (model.listUsd + rewrite(input, model.name)) * model.allowanceUsed
}

/** Real money of one try; the limits count nothing else. */
const spend = (input: ChoiceInput, model: Candidate) =>
  (model.costUsd ?? 0) + (model.allowanceUsed === undefined ? rewrite(input, model.name) : 0)

// What rules out any model, the strong one included.
const unable = (input: ChoiceInput, model: Candidate) => {
  if (denied(input, model.name)) return DENIED
  if (!model.connected) return "its provider is not connected"
  if (model.allowanceUsed !== undefined && model.allowanceUsed >= 1) return "its subscription allowance is used up"
  if (model.contextTokens !== undefined && model.contextTokens < input.task.contextTokens)
    return `its context of ${model.contextTokens} tokens is too small for ${input.task.contextTokens}`
  if (input.task.hasImages && !model.readsImages) return "it cannot read images"
  return undefined
}

const tooDear = (input: ChoiceInput, cost: number) => {
  if (cost > input.budget.leftInProject)
    return `one try costs ${money(cost)}, more than the ${money(input.budget.leftInProject)} left for the project`
  if (cost > input.budget.perTask)
    return `one try costs ${money(cost)}, above the limit of ${money(input.budget.perTask)} per task`
  return undefined
}

const removed = (input: ChoiceInput, model: Candidate) => {
  const why = unable(input, model)
  if (why) return why
  if (!allowed(input, model.name)) return "it is not on the allowed list"
  if (price(input, model) === undefined) return "it has no known price"
  if (!input.allowed && model.score === undefined) return "it has no score"
  return tooDear(input, spend(input, model))
}

const unchecked = (input: ChoiceInput) =>
  `${input.strong} is not among the candidates, so its connection, context size and price were not checked`

// An unknown price does not rule out the strong model: the user named it.
const blocked = (input: ChoiceInput) => {
  const strong = input.candidates.find((model) => model.name === input.strong)
  if (!strong) return denied(input, input.strong) ? `${DENIED}; ${unchecked(input)}` : unchecked(input)
  return unable(input, strong) ?? tooDear(input, spend(input, strong))
}

// A failed try is paid again with the strong model; unknown, it counts as the dearest model there is.
const fallback = (input: ChoiceInput) => {
  const strong = input.candidates.find((model) => model.name === input.strong)
  const known = strong && price(input, strong) !== undefined ? [strong] : input.candidates
  return {
    price: Math.max(0, ...known.flatMap((model) => price(input, model) ?? [])),
    spend: Math.max(0, ...known.map((model) => spend(input, model))),
  }
}

const option = (input: ChoiceInput, model: Candidate, excluded: string): Option => ({
  value: model.name,
  weight: 0,
  costUsd: price(input, model) === undefined ? undefined : spend(input, model),
  excluded,
})

export const shortlist: Choice["shortlist"] = (input) => {
  const candidates = input.candidates.toSorted((a, b) => byName(a.name, b.name))
  if (input.budget.leftInProject <= 0)
    return { options: [], excluded: candidates.map((model) => option(input, model, SPENT)), stop: SPENT }

  const why = blocked(input)
  if (why && !candidates.some((model) => model.name === input.strong))
    return {
      options: [],
      excluded: candidates.map((model) => option(input, model, removed(input, model) ?? why)),
      stop: why,
    }
  if (input.task.risk === "high") {
    const excluded = candidates
      .filter((model) => why !== undefined || model.name !== input.strong)
      .map((model) => option(input, model, (model.name === input.strong ? why : unable(input, model)) ?? RISK))
    if (why) return { options: [], excluded, stop: `${RISK}, but ${input.strong} cannot take it: ${why}` }
    return {
      options: candidates.filter((model) => model.name === input.strong),
      excluded,
      decided: { model: input.strong, why: RISK },
    }
  }

  const strong = fallback(input).price
  const rank = (model: Candidate) => price(input, model)! + (1 - (model.score ?? 0)) * strong
  const fitting = candidates
    .filter((model) => !removed(input, model))
    .toSorted((a, b) => rank(a) - rank(b) || byName(a.name, b.name))
  const options = fitting.slice(0, input.shortlist)
  const excluded = [
    ...candidates.flatMap((model) => {
      const reason = removed(input, model)
      return reason ? [option(input, model, reason)] : []
    }),
    ...fitting
      .slice(input.shortlist)
      .map((model) => option(input, model, `it is not among the ${input.shortlist} best by score and price`)),
  ]
  if (options.length === 1 && options[0].name === input.strong) {
    const reason = fitting.length === 1 ? "it is the only model left" : "it is the best by score and price"
    return { options, excluded, decided: { model: input.strong, why: reason } }
  }
  if (options.length > 0) return { options, excluded }
  if (why) return { options, excluded, stop: `no model fits, and ${input.strong} cannot take it: ${why}` }
  return { options, excluded, decided: { model: input.strong, why: "no other model is left" } }
}

export const pick: Choice["pick"] = (input, weights) => {
  const list = shortlist(input)
  if (list.stop) return { model: input.strong, why: list.stop, stop: list.stop }
  if (list.decided) return list.decided

  const lowest = input.task.hasCheck ? input.minChance.with_check : input.minChance.without_check
  const strong = fallback(input)
  const best = list.options
    .flatMap((model) => {
      const chance = weights.get(model.name)
      if (chance === undefined || !(chance >= lowest && chance <= 1)) return []
      if (spend(input, model) + (1 - chance) * strong.spend > input.budget.perTask) return []
      return [{ model: model.name, chance, cost: price(input, model)! + (1 - chance) * strong.price }]
    })
    .toSorted((a, b) => a.cost - b.cost || b.chance - a.chance || byName(a.model, b.model))[0]
  if (best)
    return {
      model: best.model,
      why: `lowest expected cost, ${money(best.cost)}, with a ${percent(best.chance)} chance to pass`,
    }

  const nothing = `no model reaches a ${percent(lowest)} chance within the limits`
  const why = blocked(input)
  if (!why) return { model: input.strong, why: nothing }
  const stop = `${nothing}, and ${input.strong} cannot take it: ${why}`
  return { model: input.strong, why: stop, stop }
}

export const register: Register = (lean) => lean.provide("choice", { shortlist, pick })
