`freeSlots(open, bookings, minutes)` in `src/slots.js` returns wrong gaps for a room calendar. Fix it.

`open` is `{ start, end }` in minutes of the day. `bookings` is a list of `{ start, end }` in any order; they may overlap, contain each other, touch, or reach outside the opening hours. Every range is half open: a booking that ends at 600 leaves 600 free. Return the free ranges inside the opening hours that are at least `minutes` long, in order. The input must not be changed.
