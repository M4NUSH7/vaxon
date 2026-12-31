export * as LeanRouteModels from "./models.js"

import { Model } from "@vaxon/schema/model"
import type { Allowance } from "../../lean.js"
import type { Candidate } from "../../services.js"

/** Assumed size of one try when nothing is known about the task, in tokens. */
const INPUT = 20_000
const OUTPUT = 4_000

export const find = (models: readonly Model.Info[], name: string) => {
  const ref = Model.Ref.parse(name)
  const info = models.find((model) => model.providerID === ref.providerID && model.id === ref.id)
  if (!info) return undefined
  if (ref.variant && ref.variant !== "default" && !info.variants.some((variant) => variant.id === ref.variant))
    return undefined
  return info
}

export const denied = (deny: readonly string[], name: string) =>
  deny.some(
    (entry) => name === entry || name.startsWith(`${entry}#`) || name.startsWith(`${entry}/`),
  )

/** Whether a list names this model; an entry without an effort stands for all of them, as in the choice rule. */
export const listed = (list: readonly string[], name: string) =>
  list.some((entry) => entry === name || entry === name.split("#")[0])

/** Every name the router may pick: the allowed list, or each chat model with each of its effort levels. */
export const names = (models: readonly Model.Info[], allowed: readonly string[] | undefined) =>
  allowed ??
  models
    .filter((model) => model.type === undefined || model.type === "chat")
    .flatMap((model) => {
      const name = `${model.providerID}/${model.id}`
      return model.variants.length ? model.variants.map((variant) => `${name}#${variant.id}`) : [name]
    })

function price(info: Model.Info, context: number) {
  const tiers = info.cost.filter((cost) => cost.tier === undefined || cost.tier.size < context)
  return tiers.toSorted((left, right) => (right.tier?.size ?? 0) - (left.tier?.size ?? 0))[0]
}

/** Expected normal price of one try; nothing without a known price. */
export function cost(info: Model.Info, context: number) {
  const rate = price(info, context)
  if (!rate) return undefined
  return (Math.max(context, INPUT) * rate.input + OUTPUT * rate.output) / 1_000_000
}

/** What writing the conversation into another model's cache costs. */
export function rewrite(info: Model.Info, context: number) {
  const rate = price(info, context)
  return rate ? (context * (rate.cache.write || rate.input)) / 1_000_000 : 0
}

const isSignIn = (window: Allowance) => "signIn" in window

export function candidate(
  models: readonly Model.Info[],
  name: string,
  context: number,
  allowances: readonly Allowance[],
): Candidate {
  const info = find(models, name)
  if (!info) return { name, connected: false }
  const list = cost(info, context)
  const windows = allowances.filter((window) => window.providerID === info.providerID)
  // A sign-in makes a subscription only of a model without a price; its normal price counts as nothing.
  const signIn = list === undefined && windows.some(isSignIn)
  const used = windows.filter((window) => list === undefined || !isSignIn(window)).map((window) => window.used)
  return {
    name,
    connected: true,
    contextTokens: info.limit.context,
    readsImages: info.capabilities.input.includes("image"),
    // A subscription costs no money per call, only allowance.
    ...(used.length ? { costUsd: 0, allowanceUsed: Math.max(...used) } : list === undefined ? {} : { costUsd: list }),
    ...(list !== undefined ? { listUsd: list } : signIn ? { listUsd: 0 } : {}),
  }
}
