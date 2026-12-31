import assert from "node:assert/strict"
import { check, load } from "../../harness.js"

const evaluate = async (...args) => (await load("src/formula.js")).evaluate(...args)
const is = async (text, expected) => assert.equal(await evaluate(text, { x: 3, rate_2: 0.5 }), expected, text)

await check({
  "precedence and grouping": async () => {
    await is("2 + 3 * 4 ^ 2", 50)
    await is("2 ^ 3 ^ 2", 512)
    await is("10 - 4 - 3", 3)
    await is("16 / 4 / 2", 2)
  },
  "unary minus": async () => {
    await is("-2 ^ 2", -4)
    await is("2 ^ -1", 0.5)
    await is("- - x", 3)
    await is("-x * -(1 + 1)", 6)
  },
  "decimals and names": async () => {
    await is("x * rate_2 + 0.25", 1.75)
  },
  "incomplete formulas are refused": async () => {
    for (const text of ["", "1 +", "(1", "1)", "1 2", "1 . 5", "2 $ 2", "* 2"])
      await assert.rejects(evaluate(text), SyntaxError, text)
  },
  "unknown names and division by zero": async () => {
    await assert.rejects(evaluate("y + 1"), ReferenceError)
    await assert.rejects(evaluate("constructor"), ReferenceError)
    await assert.rejects(evaluate("1 / (2 - 2)"), RangeError)
  },
})
