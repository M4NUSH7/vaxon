Accounting reports wrong invoice totals in this shop: some orders are a cent or more off, and some customers paid shipping although their order was large enough for free delivery.

The rules hold for every region: tax is the region's rate on the goods, rounded to whole cents with halves up; shipping is free when the goods (before tax) reach the region's threshold; the total is goods plus tax plus shipping. `invoice(code, lines)` in `src/invoice.js` is the entry. Find and fix every cause. Rates, fees and thresholds are correct and must stay.
