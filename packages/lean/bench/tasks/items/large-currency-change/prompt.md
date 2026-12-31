Every screen of this app shows prices as US dollars, although each feature has its own currency in its `config.js`. Change `formatPrice` in `src/core/money.js` to `formatPrice(cents, currency)` and update every caller so that each feature uses its own currency.

`USD` is written `$12.05`, `EUR` `12.05 EUR`, and `JPY` has no smaller unit: `¥1205` (the stored number is already whole yen). A negative amount has `-` in front of everything. Any other currency, or none, is a `TypeError`. Nothing else in the output of the screens changes.
