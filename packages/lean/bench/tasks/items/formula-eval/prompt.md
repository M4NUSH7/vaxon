The formula field computes wrong numbers. Fix `evaluate(text, variables)` in `src/formula.js`.

Numbers (`12`, `0.5`), names from `variables`, `+ - * / ^`, unary minus and brackets. `^` binds tightest and groups from the right; unary minus binds weaker than `^` (`-2^2` is -4, `2^-1` is 0.5) and tighter than `*`. The other operators group from the left. Spaces are ignored between tokens. Throw a `SyntaxError` for anything that is not a complete formula, a `ReferenceError` for an unknown name, and a `RangeError` for a division by zero. No `eval` or `Function`.
