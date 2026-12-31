import { LeanFeatures } from "../../../src/features"
import type { Register } from "../../../src/lean"

/** The models of a test have no score and no price, so every one is offered; the decision between them is a real one. */
const register: Register = (lean) =>
  lean.provide("choice", {
    shortlist: (input) => ({ options: input.candidates.filter((item) => item.connected), excluded: [] }),
    pick: (_input, weights) => ({ model: [...weights.keys()][0]!, why: "the first" }),
  })
Object.assign(LeanFeatures.ALL.find((feature) => feature.folder === "router/choice")!, { register })
