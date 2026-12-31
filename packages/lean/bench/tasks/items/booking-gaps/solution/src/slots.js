export function freeSlots(open, bookings, minutes) {
  const free = []
  let cursor = open.start
  const add = (end) => {
    if (end - cursor >= minutes && end > cursor) free.push({ start: cursor, end })
  }
  for (const booking of bookings.toSorted((a, b) => a.start - b.start)) {
    add(Math.min(booking.start, open.end))
    cursor = Math.max(cursor, booking.end)
  }
  add(open.end)
  return free
}
