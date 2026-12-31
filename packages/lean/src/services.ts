export * as LeanServices from "./services.js"

import { Effect, Stream } from "effect"
import type { Settings } from "./settings.js"
import type { Asked, Entry, Kind, Line, Option, Outcome, Point, Receipt, Source, TaskKind, Verdict } from "./lines.js"

/** One session as the list shows it: a row of the `sessions` table. */
export interface SessionSummary {
  readonly id: string
  /** The session whose agent started this one. */
  readonly parent?: string
  /** The agent the session began with. */
  readonly agent?: string
  readonly file: string
  readonly title: string
  readonly startedAt: number
  readonly durationMs?: number
  readonly branch?: string
  readonly commit?: string
  readonly configHash: string
  readonly harness: string
  readonly costUsd: number
  readonly listUsd: number
  readonly tokens: number
  readonly agents: number
  readonly failures: number
  readonly timeouts: number
  readonly receipt?: Verdict
}

/** One try of one agent at one task: a row of the `attempts` table, and without the ids one of the history. */
export interface Attempt {
  readonly id: string
  readonly session: string
  readonly task: number
  readonly attempt: number
  readonly agent: string
  readonly parent?: string
  readonly taskKind: TaskKind
  readonly risk: "normal" | "high"
  readonly model: string
  readonly effort?: string
  readonly pickedBy: "user" | "agent_file" | "fixed" | "risk" | "router" | "escalation"
  readonly tokensIn?: number
  readonly tokensCached?: number
  readonly tokensOut?: number
  readonly costUsd?: number
  readonly listUsd?: number
  readonly startedAt: number
  readonly endedAt?: number
  readonly verdict?: Verdict
  /** Only `model` counts against a model. */
  readonly failure?: "model" | "tool" | "timeout" | "limit" | "provider" | "setup" | "interrupted"
  /** Names of the features that were on. */
  readonly features: readonly string[]
}

// [SOT:seam:log] written by the activity log, used by every other feature and by the page
export interface Log {
  /** Writes one line and returns its id. The same `id` a second time ends or completes that action. */
  readonly write: <K extends Kind>(entry: Entry<K>) => Effect.Effect<string>
  /** Creates or completes an attempt; the last values given for an `id` count. */
  readonly attempt: (attempt: Attempt) => Effect.Effect<void>
  /** All lines of a session in order, one per action, the last state of each. */
  readonly lines: (session: string, after?: number) => Effect.Effect<readonly Line[]>
  readonly sessions: () => Effect.Effect<readonly SessionSummary[]>
  readonly attempts: (filter?: { readonly session?: string }) => Effect.Effect<readonly Attempt[]>
  /** New lines of all sessions of this project from now on. */
  readonly live: Stream.Stream<Line>
  /** Which task and try a session is at now. */
  readonly current: (session: string) => Effect.Effect<{ readonly task: number; readonly attempt: number }>
}

export interface Question {
  /** The option this question is about: a model name, or the id of a fact. */
  readonly value: string
  readonly text: string
  readonly costUsd?: number
}

export interface Ask {
  readonly point: Point
  readonly session: string
  readonly agent: string
  readonly parentId?: string
  /** What was asked in one sentence, for the log. */
  readonly question: string
  /** Version of the wording. */
  readonly questionSet: string
  /** Everything the answer depends on. The same input gives the same hash. */
  readonly input: Readonly<Record<string, unknown>>
  readonly questions: readonly Question[]
  /** Options that were removed before asking, for the log. */
  readonly excluded?: readonly Option[]
  /** Turns the weights into the choice; pure, so a replayed answer gives the same choice. */
  readonly rule: { readonly name: string; readonly choose: (weights: ReadonlyMap<string, number>) => string }
}

export interface Decided {
  /** Id of the line in the log, for the outcome. */
  readonly id: string
  readonly chosen: string
  readonly weights: ReadonlyMap<string, number>
  readonly inputHash: string
  readonly attempts: readonly Asked[]
  readonly answeredBy: string
  readonly source: Source
}

// [SOT:seam:decisions] asks the decision chain; implemented by the decision feature
export interface Decisions {
  /** Waits for the chain. Undefined when nobody answered: the caller then uses its own safe choice. */
  readonly ask: (ask: Ask) => Effect.Effect<Decided | undefined>
  readonly outcome: (id: string, outcome: Outcome) => Effect.Effect<void>
}

export interface Candidate {
  /** `provider/model` or `provider/model#effort`. */
  readonly name: string
  /** Chance to pass from public scores and own results, 0 to 1; missing when there is no score. */
  readonly score?: number
  /** Real money expected for one try. */
  readonly costUsd?: number
  /** Normal price expected for one try. */
  readonly listUsd?: number
  readonly contextTokens?: number
  readonly readsImages?: boolean
  readonly connected: boolean
  /** How full the tightest window of a subscription is, 0 to 1; missing for a paid key. */
  readonly allowanceUsed?: number
  /** What rewriting the running conversation into this model's cache costs. */
  readonly switchUsd?: number
}

// [SOT:seam:sign-in] a provider signed in without a key, whose models without a price are a subscription
export interface SignIn {
  readonly providerID: string
  /** With `used` 0 it is an allowance of the host that nothing fills. */
  readonly window: "rolling"
  readonly used: number
  readonly signIn: true
}

export interface Task {
  readonly kind: TaskKind
  readonly risk: "normal" | "high"
  /** Names of the paths the task touches or mentions. */
  readonly files: readonly string[]
  readonly hasCheck: boolean
  readonly contextTokens: number
  readonly hasImages: boolean
}

export interface ChoiceInput {
  readonly task: Task
  /** With the strong model among them: without it nobody checked that one, so both rules stop. */
  readonly candidates: readonly Candidate[]
  readonly strong: string
  readonly allowed?: readonly string[]
  readonly deny: readonly string[]
  readonly minChance: { readonly with_check: number; readonly without_check: number }
  readonly shortlist: number
  readonly budget: { readonly perTask: number; readonly leftInProject: number }
  /** The model in use and what rewriting the conversation for another one costs; missing at the start of a session. */
  readonly running?: { readonly model: string; readonly switchUsd: number }
}

export interface Shortlist {
  /** At most `shortlist` candidates in a fixed order. */
  readonly options: readonly Candidate[]
  readonly excluded: readonly Option[]
  /** Set when no question is needed: a risk path, a spent budget, or the strong model as the only option. */
  readonly decided?: { readonly model: string; readonly why: string }
  /** Set when the user has to be asked: no model fits, and the strong one cannot take the task or was not checked. */
  readonly stop?: string
}

// [SOT:seam:choice] pure rules without any call; implemented by the router's choice part
export interface Choice {
  readonly shortlist: (input: ChoiceInput) => Shortlist
  /** The cheapest option with an accepted chance, else the strong model; `stop` is set when that one needs the user's word. */
  readonly pick: (
    input: ChoiceInput,
    weights: ReadonlyMap<string, number>,
  ) => { readonly model: string; readonly why: string; readonly stop?: string }
}

export interface Score {
  readonly model: string
  readonly value: number
  readonly source: string
  readonly date: string
  readonly version: string
}

// [SOT:seam:scores] public scores and own results; implemented by the router's scores part
export interface Scores {
  readonly get: (model: string, kind: TaskKind) => Effect.Effect<Score | undefined>
  /** Which of these models have no score, so that a list can name them. */
  readonly missing: (models: readonly string[]) => Effect.Effect<readonly string[]>
  /** Keeps a finished attempt for all projects, without any text of the task. */
  readonly learn: (attempt: Attempt & { readonly hasCheck: boolean }) => Effect.Effect<void>
}

export interface Route {
  readonly session: string
  readonly model: string
  readonly pickedBy: Attempt["pickedBy"]
  readonly why: string
  readonly taskKind: TaskKind
  readonly risk: "normal" | "high"
  readonly at: number
  readonly decisionId?: string
  /** The models that were left out for want of a price or a score. */
  readonly leftOut?: string
}

// [SOT:seam:router] what the router chose; implemented by the router's attach part
export interface Router {
  readonly current: (session: string) => Effect.Effect<Route | undefined>
  /** Hands the running task to the strong model once, with a note of what was tried. False when it already has it. */
  readonly escalate: (session: string, note: string) => Effect.Effect<boolean>
}

export interface CheckRun {
  readonly command: string
  readonly level: "quick" | "full"
  readonly state: "passed" | "failed" | "timeout"
  readonly exit?: number
  readonly tookMs: number
  readonly output: string
  /** Id of the line in the log. */
  readonly line: string
}

export interface CheckResult {
  readonly session: string
  readonly task: number
  readonly receipt: Receipt
  readonly runs: readonly CheckRun[]
  /** How often this task was sent back so far. */
  readonly returns: number
}

// [SOT:seam:checks] results of the project's own checks; implemented by the checks
export interface Checks {
  readonly last: (session: string) => Effect.Effect<CheckResult | undefined>
  /** Every finished result, in the order they finish. */
  readonly results: Stream.Stream<CheckResult>
  /** Whether this project names any check. */
  readonly configured: () => boolean
}

export type Environment = Record<string, string | undefined>

// [SOT:seam:keys] what a started command may see; implemented by the key removal
export interface Keys {
  /**
   * Returns a copy without provider keys and other secrets. For `git`, the version control calls of the tool itself, it
   * removes only keys of model providers: a name that also serves git, such as GITHUB_TOKEN, stays, or sign-in breaks.
   */
  readonly clean: (target: "shell" | "terminal" | "mcp" | "check" | "git", env: Environment) => Environment
}

export type Category = "decision" | "progress" | "convention" | "preference" | "fact" | "lesson" | "reference"
export type Trust = "user" | "check" | "script" | "writer"

export interface Fact {
  readonly id: string
  readonly category: Category
  readonly text: string
  readonly why: string
  readonly scope: "project" | "global"
  readonly trust: Trust
  readonly session: string
  /** Ids of the lines in the log it comes from. */
  readonly events: readonly string[]
  readonly quote: string
  readonly files: readonly string[]
  readonly tags: readonly string[]
  readonly commit?: string
  readonly validFrom: number
  readonly replaces?: string
  readonly decisionId: string
  readonly createdAt: number
}

/** Whether a fact can be used as it is. A script decides it, never a model. */
export type Mark = { readonly mark: "use" } | { readonly mark: "check again"; readonly reason: string }
export type MarkedFact = Fact & Mark

export type Proposal = Omit<Fact, "id" | "replaces" | "decisionId" | "createdAt">

export type Stored =
  | { readonly result: "stored"; readonly id: string }
  | {
      readonly result: "rejected"
      /** `no_decision`: nobody could decide, so the same proposal may be made again; every other reason is final. */
      readonly reason: "no_quote" | "too_long" | "secret" | "repeat" | "bad_category" | "no_source" | "no_decision"
    }

export interface MemoryState {
  readonly facts: number
  readonly rejected: number
  readonly lastWrite?: number
  /** False when a stored fact no longer matches its checksum. */
  readonly intact: boolean
}

// [SOT:seam:memory] facts of this project; implemented by the memory store
export interface Memory {
  /**
   * At most `return_max` facts in force, chosen with the decision model; `conflicting` ones contradict each other. With
   * `ids` it returns the facts in force with these ids, without a search or a decision.
   */
  readonly find: (query: {
    readonly session: string
    readonly agent: string
    readonly text: string
    readonly ids?: readonly string[]
  }) => Effect.Effect<{
    readonly facts: readonly MarkedFact[]
    readonly conflicting: readonly (readonly [string, string])[]
  }>
  /** Checks a proposal and stores it. Only the memory agent and its scripts may call this; no tool leads here. */
  readonly propose: (proposal: Proposal) => Effect.Effect<Stored>
  readonly reject?: (refusal: { session: string; reason: string; text: string }) => Effect.Effect<void>
  /** Facts related to a text without a decision, for the writer. */
  readonly related: (text: string, limit: number) => Effect.Effect<readonly Fact[]>
  /** Up to which `seq` the writer has read a session. */
  readonly position: (session: string) => Effect.Effect<number>
  readonly advance: (session: string, seq: number) => Effect.Effect<void>
  readonly state: () => Effect.Effect<MemoryState>
  readonly list: (options?: {
    readonly ended?: boolean
  }) => Effect.Effect<readonly (Fact & { readonly endedAt?: number })[]>
}

export interface Usage {
  readonly minutes: number
  readonly dollars: number
}

// [SOT:seam:limits] time and money used; implemented by the limits
export interface Limits {
  /** Used by a session with all its subagents. */
  readonly session: (session: string) => Effect.Effect<Usage>
  readonly agent: (session: string) => Effect.Effect<Usage>
  /** Real money spent in this project so far. */
  readonly project: () => Effect.Effect<number>
}

export interface CompactionFacts {
  readonly changedFiles: readonly string[]
  readonly failingChecks: readonly string[]
  readonly decisions: readonly string[]
  readonly openTasks: readonly string[]
}

// [SOT:seam:compaction] exact facts that survive a summary; implemented by the compaction facts
export interface Compaction {
  readonly facts: (session: string) => Effect.Effect<CompactionFacts>
}

// [SOT:seam:memory-writer] implemented by the memory agent
export interface MemoryWriter {
  /** Reads what is new in a session's log now, also when only few lines are new. */
  readonly flush: (session: string) => Effect.Effect<void>
}

/** What the page shows of a project before any session is opened; the page reads lines of a session one by one. */
export interface PageData {
  readonly project: { readonly directory: string; readonly name: string }
  readonly settings: Settings
  readonly problems: readonly string[]
  readonly sessions: readonly SessionSummary[]
  readonly attempts: readonly Attempt[]
  readonly spentUsd: number
  readonly memory: MemoryState & { readonly list: readonly Fact[] }
}

export interface Services {
  readonly log: Log
  readonly decisions: Decisions
  readonly choice: Choice
  readonly scores: Scores
  readonly router: Router
  readonly checks: Checks
  readonly keys: Keys
  readonly memory: Memory
  readonly memoryWriter: MemoryWriter
  readonly limits: Limits
  readonly compaction: Compaction
}

const nothing = Effect.succeed(undefined)

/** Stands in for a feature that is switched off, and for one that a test leaves out: does nothing, finds nothing. */
export const INERT: Services = {
  log: {
    write: (entry) => Effect.succeed(entry.id ?? ""),
    attempt: () => Effect.void,
    lines: () => Effect.succeed([]),
    sessions: () => Effect.succeed([]),
    attempts: () => Effect.succeed([]),
    live: Stream.empty,
    current: () => Effect.succeed({ task: 1, attempt: 1 }),
  },
  decisions: { ask: () => nothing, outcome: () => Effect.void },
  choice: {
    shortlist: (input) => ({ options: [], excluded: [], decided: { model: input.strong, why: "no choice rule" } }),
    pick: (input) => ({ model: input.strong, why: "no choice rule" }),
  },
  scores: {
    get: () => nothing,
    missing: (models) => Effect.succeed(models),
    learn: () => Effect.void,
  },
  router: { current: () => nothing, escalate: () => Effect.succeed(false) },
  checks: { last: () => nothing, results: Stream.empty, configured: () => false },
  keys: { clean: (_target, env) => ({ ...env }) },
  memory: {
    find: () => Effect.succeed({ facts: [], conflicting: [] }),
    propose: () => Effect.succeed({ result: "rejected", reason: "no_source" }),
    related: () => Effect.succeed([]),
    position: () => Effect.succeed(0),
    advance: () => Effect.void,
    state: () => Effect.succeed({ facts: 0, rejected: 0, intact: true }),
    list: () => Effect.succeed([]),
  },
  memoryWriter: { flush: () => Effect.void },
  limits: {
    session: () => Effect.succeed({ minutes: 0, dollars: 0 }),
    agent: () => Effect.succeed({ minutes: 0, dollars: 0 }),
    project: () => Effect.succeed(0),
  },
  compaction: {
    facts: () => Effect.succeed({ changedFiles: [], failingChecks: [], decisions: [], openTasks: [] }),
  },
}
