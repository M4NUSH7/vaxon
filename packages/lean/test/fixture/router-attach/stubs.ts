import { Effect, Stream } from "effect"
import { LeanFeatures } from "../../../src/features"
import type { Register } from "../../../src/lean"

/**
 * Stands in for the parts the router uses, loaded into the server before it starts. LEAN_TEST_ROUTE picks what goes
 * wrong or what else happens: "broken" decisions, a "spent" project budget, or "checks" that escalate. With "real" the
 * choice rule and the decisions are the tool's own.
 */
const mode = process.env.LEAN_TEST_ROUTE ?? ""

function stand(folder: string, register: (real: Register) => Register) {
  if (mode === "real" && ["router/choice", "decision"].includes(folder)) return
  const place = LeanFeatures.ALL.findIndex((feature) => feature.folder === folder)
  if (place < 0) throw new Error(`There is no ${folder} to stand in for`)
  Object.assign(LeanFeatures.ALL[place]!, { register: register(LeanFeatures.ALL[place]!.register) })
}

stand("router/attach", (real) => (lean) => Effect.sync(() => console.log("router registered")).pipe(Effect.andThen(real(lean))))

stand("router/choice", () => (lean) =>
  lean.provide("choice", {
    shortlist: (input) => ({ options: input.candidates.filter((item) => item.connected), excluded: [] }),
    pick: (_input, weights) => ({
      model: [...weights].toSorted((left, right) => right[1] - left[1])[0]![0],
      why: "best weight",
    }),
  }),
)

stand("decision", () => (lean) =>
  lean.provide("decisions", {
    ask: (ask) =>
      mode === "broken"
        ? Effect.die(new Error("no decisions"))
        : Effect.sleep("300 millis").pipe(
            Effect.as({
              id: "dec_1",
              chosen: ask.point === "subagent" ? "test/small" : "test/main",
              weights: new Map([[ask.point === "subagent" ? "test/small" : "test/main", 1]]),
              inputHash: "hash",
              attempts: [],
              answeredBy: "test/test-decision",
              source: "decision" as const,
            }),
          ),
    outcome: () => Effect.void,
  }),
)

stand("limits", () => (lean) =>
  lean.provide("limits", {
    session: () => Effect.succeed({ minutes: 0, dollars: 0 }),
    agent: () => Effect.succeed({ minutes: 0, dollars: 0 }),
    project: () => Effect.succeed(mode === "spent" ? 100 : 0),
  }),
)

stand("checks", () => (lean) =>
  lean.ctx.event.subscribe({ types: ["session.execution.succeeded"] }).pipe(
    Stream.runForEach((event) =>
      mode === "checks" ? lean.services.router.escalate(event.data.sessionID, "the check fails") : Effect.void,
    ),
    Effect.forkScoped({ startImmediately: true }),
    Effect.asVoid,
  ),
)
