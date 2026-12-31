Build the bookkeeping library in `src/`. Work through the steps in order; later steps change what earlier ones built.

1. `money.js`: `parseAmount(text)` turns `"12"`, `"12.3"` or `"-0.05"` into whole cents; anything else (more decimals, spaces, signs like `+`, empty) is a `SyntaxError`. `formatAmount(cents)` writes `"-0.05"`, always two decimals.
