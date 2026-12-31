Bills split with `src/split.js` do not add up. Fix `split(totalCents, weights)`.

It returns one whole number of cents per weight, and they always add up to `totalCents`. Each share is the exact share rounded toward zero, and the cents left over go one each to the largest dropped fractions; on a tie the earlier entry wins. A negative total (a refund) gives the exact mirror of the positive one. A weight of zero gets nothing. Throw a `RangeError` for a total that is not a safe integer, an empty list, a negative or non-finite weight, or weights that add up to zero.
