export * as LeanBenchArms from "./arms.js"

import { isRecord } from "@vaxon/util/record"
import { parse, type ParseError } from "jsonc-parser"
import { TaskKind } from "../../src/lines.js"
import type { Task } from "./index.js"

/** A: stock, strong. B: stock, cheap. C: ours, strong, no router. D: cheap first, strong on failure. E: automatic router. */
export const ARMS = ["A", "B", "C", "D", "E"] as const
export type Arm = (typeof ARMS)[number]

/** What the five arms share: the two models, the decision chain and the providers they come from. */
export interface Setup {
  /** `provider/model` or `provider/model#effort`. */
  readonly strong: string
  readonly cheap: string
  readonly decisions: readonly string[]
  /** The `providers` section of `vaxon.jsonc`, the same in every arm. */
  readonly providers: Readonly<Record<string, unknown>>
  /** Sections of `lean` that replace the ones of arms C to E, such as project budgets. */
  readonly features?: Readonly<Record<string, unknown>>
  /** Variables the tool gets besides the ones a process needs, such as the key a provider names. */
  readonly env?: Readonly<Record<string, string>>
}

const on = { enabled: true }

const ours = (setup: Setup) => ({
  log: on,
  ask: on,
  checks: { mode: "return" },
  memory: on,
  limits: on,
  edits: on,
  output: on,
  compaction_facts: on,
  keys: on,
  agents: on,
  ...(setup.decisions.length ? { decision: { chain: setup.decisions, replay: true } } : {}),
  ...setup.features,
})

function lean(arm: Arm, setup: Setup): Record<string, unknown> {
  // Nobody is there to answer the trust question, and a task's checks are named in its project's settings.
  const trust = { enabled: false }
  // The log only records, and every run has to keep one.
  if (arm === "A" || arm === "B") return { log: on, trust }
  const { router: own, ...rest }: Record<string, unknown> = { ...ours(setup), trust }
  if (arm === "C") return rest
  // The user's router settings count under the parts that make the arm.
  const router = (made: Record<string, unknown>) => ({ ...rest, router: { ...(isRecord(own) ? own : {}), ...made } })
  if (arm === "E") return router({ mode: "auto", strong: setup.strong, allowed: [setup.cheap, setup.strong] })
  const fixed = Object.fromEntries(TaskKind.literals.map((kind) => [kind, setup.cheap]))
  return router({ mode: "fixed", strong: setup.strong, fixed })
}

/** The user's settings file of one arm. Everything outside `model` and `lean` is the same in all arms. */
export function settings(arm: Arm, setup: Setup) {
  return {
    model: arm === "B" || arm === "D" ? setup.cheap : setup.strong,
    providers: setup.providers,
    // Nobody is there to answer a question, and the classifier would differ between the tool lists.
    permissions: [
      { action: "*", resource: "*", effect: "allow" },
      { action: "question", resource: "*", effect: "deny" },
      { action: "classify", resource: "*", effect: "deny" },
      { action: "external_directory", resource: "*", effect: "deny" },
    ],
    // Each of these makes model calls of its own.
    warming: false,
    agents: { title: { disabled: true }, compaction: { model: setup.strong } },
    lean: lean(arm, setup),
  }
}

/** Providers the benchmark could call that are not on this PC. Any of them needs a spending limit. */
export function paid(setup: Setup): string[] {
  const sections = ARMS.map((arm) => lean(arm, setup))
  const named = [setup.strong, setup.cheap, ...setup.decisions, ...sections.flatMap(models)].map(
    (model) => model.split("/")[0]!,
  )
  return [...new Set([...Object.keys(setup.providers), ...named])].filter((name) => !local(setup.providers[name]))
}

/** Models the setup defines for a paid provider without saying what they cost. */
export function unpriced(setup: Setup): string[] {
  return paid(setup).flatMap((name) => {
    const provider = setup.providers[name]
    const defined = isRecord(provider) && isRecord(provider.models) ? provider.models : {}
    return Object.entries(defined)
      .filter(([, model]) => !isRecord(model) || !model.cost || (Array.isArray(model.cost) && !model.cost.length))
      .map(([id]) => `${name}/${id}`)
  })
}

function models(section: Record<string, unknown>): string[] {
  const router = isRecord(section.router) ? section.router : {}
  const decision = isRecord(section.decision) ? section.decision : {}
  return [
    router.strong,
    ...(Array.isArray(router.allowed) ? router.allowed : []),
    ...Object.values(isRecord(router.fixed) ? router.fixed : {}),
    ...(Array.isArray(decision.chain) ? decision.chain : []),
  ].filter((model) => typeof model === "string")
}

/** A provider is local when it gives an address and every address it gives is on this PC. */
function local(provider: unknown) {
  const addresses = addressesIn(provider)
  return addresses.length > 0 && addresses.every(loopback)
}

function addressesIn(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(addressesIn)
  if (!isRecord(value)) return []
  return Object.entries(value).flatMap(([key, inner]) => (key === "baseURL" ? [inner] : addressesIn(inner)))
}

function loopback(address: unknown) {
  if (typeof address !== "string" || !URL.canParse(address)) return false
  const host = new URL(address).hostname
  return host === "localhost" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host)
}

/** A task may name its project's checks in its own settings file; anything else there would change an arm. */
export function refused(task: Task): string[] {
  return Object.entries(task.files).flatMap(([file, text]) => {
    if (!/(^|[\\/])(vaxon|opencode)\.jsonc?$/i.test(file)) return []
    const errors: ParseError[] = []
    const value: unknown = parse(text, errors, { allowTrailingComma: true })
    if (!errors.length && only(value, ["lean"]) && only(value.lean, ["checks"]) && only(value.lean.checks, CHECKS))
      return []
    return [`${task.id}: ${file} may set only lean.checks.quick and lean.checks.full`]
  })
}

const CHECKS = ["quick", "full"]

function only(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value === undefined ? false : isRecord(value) && Object.keys(value).every((key) => keys.includes(key))
}
